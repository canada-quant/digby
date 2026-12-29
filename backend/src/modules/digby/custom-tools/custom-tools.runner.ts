/**
 * User-defined custom tools — isolated execution runners for all 3 non-MCP kinds:
 *
 *   1. `http`       — Fixed origin validated by `assertUserMcpUrl` + typed path/query/
 *                     header/body interpolation + `guardedHttpRequest` (SSRF, connect-time
 *                     DNS rebinding check, no redirects, body cap) + secret scrubbing.
 *   2. `javascript` — Isolated `node:worker_threads` Worker (`env: {}`, 48 MB heap cap,
 *                     hard `worker.terminate()` wall-clock timeout) running a locked-down
 *                     `node:vm` realm (`Object.create(null)`, `codeGeneration: { strings: false,
 *                     wasm: false }`, `microtaskMode: 'afterEvaluate'`). Zero Docker needed.
 *   3. `python`     — Digby's existing isolated `--network none` `chat-python-sandbox`
 *                     via `runPythonTool` (runs locally on self-host/dev/box C or over Redis
 *                     on box C from prod web boxes; never falls back to the host).
 */

import vm from 'node:vm';
import { Worker } from 'node:worker_threads';
import { assertUserMcpUrl } from '../user-mcp/url-guard';
import { guardedHttpRequest, toMcpClientError } from '../user-mcp/mcp-client';
import { scrubSecrets } from '../user-mcp/user-mcp-tools';
import type { CustomHttpMethod } from './custom-tools.store';

export const CUSTOM_TOOL_RESULT_MAX_CHARS = 30_000;
export const CUSTOM_TOOL_HTTP_TIMEOUT_DEFAULT_MS = 30_000;
export const CUSTOM_TOOL_HTTP_TIMEOUT_MAX_MS = 60_000;
export const CUSTOM_TOOL_JS_TIMEOUT_DEFAULT_MS = 3_000;
export const CUSTOM_TOOL_JS_TIMEOUT_MAX_MS = 5_000;
export const CUSTOM_TOOL_PYTHON_TIMEOUT_DEFAULT_SEC = 30;
export const CUSTOM_TOOL_PYTHON_TIMEOUT_MAX_SEC = 120;
export const CUSTOM_TOOL_PYTHON_ARGS_MAX_BYTES = 64 * 1024;

const FORBIDDEN_HTTP_HEADERS = new Set([
  'host', 'content-length', 'connection', 'transfer-encoding', 'upgrade', 'te', 'trailer',
  'keep-alive', 'cookie', 'proxy-authorization', 'forwarded', 'x-forwarded-for', 'x-forwarded-host',
]);

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

export interface CustomToolRunOutput {
  ok: boolean;
  output: string;
  latencyMs: number;
  status?: number;
  error?: string;
}

// ── Shared helpers ───────────────────────────────────────────────────────────

function clampOutput(text: string, maxChars = CUSTOM_TOOL_RESULT_MAX_CHARS): string {
  const s = String(text ?? '').trim();
  if (!s) return '(the tool returned no output)';
  if (s.length <= maxChars) return s;
  return `${s.slice(0, maxChars)}\n[… truncated — ${s.length - maxChars} more characters]`;
}

function argScalar(args: Record<string, unknown>, key: string): string {
  if (!Object.prototype.hasOwnProperty.call(args, key)) return '';
  const v = args[key];
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try { return JSON.stringify(v); } catch { return ''; }
}

/** Extract a safe dotted property path from parsed JSON (blocks prototype pollution keys). */
export function extractResponsePath(data: unknown, dottedPath: string | null | undefined): unknown {
  const p = String(dottedPath ?? '').trim();
  if (!p) return data;
  let cur: any = data;
  for (const seg of p.split('.')) {
    const key = seg.trim();
    if (!key || FORBIDDEN_PATH_SEGMENTS.has(key)) return undefined;
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(key)) {
      cur = cur[Number(key)];
    } else if (Object.prototype.hasOwnProperty.call(cur, key)) {
      cur = cur[key];
    } else {
      return undefined;
    }
  }
  return cur;
}

/** Render a JSON or plain-text body template with `{{arg}}` substitution. */
export function renderHttpBody(template: string, args: Record<string, unknown>): { body: string; isJson: boolean } {
  const trimmed = template.trim();
  // Support `"{{arg}}"` typed JSON substitution when the whole template parses as JSON after replacing quoted tokens.
  const replaced = trimmed.replace(/"\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}"|\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}/g, (match, quotedKey, bareKey) => {
    const key = quotedKey || bareKey;
    const has = Object.prototype.hasOwnProperty.call(args, key);
    const val = has ? args[key] : undefined;
    if (quotedKey) {
      // Quoted placeholder inside JSON: serialize as valid JSON value (preserves numbers/booleans/arrays/objects/strings safely).
      return val === undefined ? 'null' : JSON.stringify(val);
    }
    if (val === undefined || val === null) return '';
    if (typeof val === 'string') return val;
    try { return JSON.stringify(val); } catch { return ''; }
  });
  try {
    const parsed = JSON.parse(replaced);
    if (parsed !== null && typeof parsed === 'object') {
      return { body: replaced, isJson: true };
    }
  } catch { /* plain text */ }
  return { body: replaced, isJson: false };
}

// ── 1. HTTP Custom Tool Runner ───────────────────────────────────────────────

export interface RunHttpCustomToolInput {
  method: CustomHttpMethod;
  baseUrl: string;
  pathTemplate: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  secretHeaders?: Record<string, string>;
  bodyTemplate?: string | null;
  responsePath?: string | null;
  timeoutMs?: number;
  args: Record<string, unknown>;
}

/**
 * Build and validate the final HTTP URL from a fixed `baseUrl` + `pathTemplate` + `query`.
 * Enforces that substitutions can NEVER alter scheme, host, port, or origin (authority-smuggling proof).
 */
export function buildSafeCustomHttpUrl(
  baseUrl: string,
  pathTemplate: string,
  query: Record<string, string> | undefined,
  args: Record<string, unknown>,
): URL {
  if (/\{\{|\}\}/.test(baseUrl)) {
    throw new Error('baseUrl must be a fixed URL without {{placeholders}} — put dynamic parts in pathTemplate or query.');
  }
  const base = assertUserMcpUrl(baseUrl);
  const rawPath = String(pathTemplate ?? '').trim();
  if (rawPath && !rawPath.startsWith('/')) {
    throw new Error('pathTemplate must be empty or start with "/".');
  }
  const interpolatedPath = rawPath.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}/g, (_m, key: string) =>
    encodeURIComponent(argScalar(args, key)),
  );
  if (/^\/\//.test(interpolatedPath) || /[\r\n]/.test(interpolatedPath)) {
    throw new Error('Resolved path is invalid (protocol-relative or contains line breaks).');
  }
  // Join base pathname + interpolatedPath cleanly without ever letting pathTemplate override authority.
  const basePath = base.pathname.replace(/\/+$/, '');
  const combinedPath = interpolatedPath ? `${basePath}${interpolatedPath}` : (base.pathname || '/');
  const finalUrl = new URL(base.toString());
  finalUrl.pathname = combinedPath;
  if (query && typeof query === 'object') {
    for (const [k, rawVal] of Object.entries(query)) {
      const val = String(rawVal ?? '').replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}/g, (_m, key: string) =>
        argScalar(args, key),
      );
      if (val !== '' || !/\{\{/.test(String(rawVal ?? ''))) {
        finalUrl.searchParams.set(k, val);
      }
    }
  }
  // Hard invariant: origin MUST remain byte-identical to the configured baseUrl.
  if (finalUrl.origin !== base.origin || finalUrl.protocol !== base.protocol) {
    throw new Error('Resolved URL origin changed from configured baseUrl — refused.');
  }
  return assertUserMcpUrl(finalUrl.toString());
}

export async function runHttpCustomTool(input: RunHttpCustomToolInput): Promise<CustomToolRunOutput> {
  const t0 = Date.now();
  const secrets: Array<string | null> = [
    input.baseUrl,
    ...Object.values(input.secretHeaders ?? {}),
  ];
  try {
    const finalUrl = buildSafeCustomHttpUrl(input.baseUrl, input.pathTemplate, input.query, input.args);
    let explicitContentType: string | undefined;
    const mergedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.headers ?? {})) {
      const name = String(k ?? '').trim();
      if (!name || FORBIDDEN_HTTP_HEADERS.has(name.toLowerCase())) continue;
      const val = String(v ?? '').replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}/g, (_m, key: string) =>
        argScalar(input.args, key),
      );
      if (/[\r\n]/.test(val)) continue;
      if (name.toLowerCase() === 'content-type') {
        explicitContentType = val.trim() || undefined;
        continue;
      }
      mergedHeaders[name] = val;
    }
    for (const [k, v] of Object.entries(input.secretHeaders ?? {})) {
      const name = String(k ?? '').trim();
      if (!name || FORBIDDEN_HTTP_HEADERS.has(name.toLowerCase()) || /[\r\n]/.test(v)) continue;
      if (name.toLowerCase() === 'content-type') {
        explicitContentType = v.trim() || undefined;
        continue;
      }
      mergedHeaders[name] = v;
    }

    let jsonBody: unknown;
    let rawBody: string | undefined;
    let bodyContentType: string | undefined;
    const hasBody = input.method !== 'GET' && input.bodyTemplate !== undefined && input.bodyTemplate !== null && String(input.bodyTemplate).trim() !== '';
    if (hasBody) {
      const rendered = renderHttpBody(String(input.bodyTemplate), input.args);
      const explicitNonJson = !!explicitContentType && !/(?:^|\/|\+)json(?:$|;|\s)/i.test(explicitContentType);
      if (rendered.isJson && !explicitNonJson) {
        const parsed = JSON.parse(rendered.body);
        if (explicitContentType && explicitContentType.toLowerCase() !== 'application/json') {
          rawBody = JSON.stringify(parsed);
          bodyContentType = explicitContentType;
        } else {
          jsonBody = parsed;
        }
      } else {
        rawBody = rendered.body;
        bodyContentType = explicitContentType || 'text/plain; charset=utf-8';
      }
    } else if (input.method !== 'GET' && input.bodyTemplate === undefined && Object.keys(input.args).length > 0 && !/\{\{/.test(input.pathTemplate) && !Object.keys(input.query ?? {}).length) {
      // Ergonomic default for POST/PUT/PATCH when no bodyTemplate was specified: send args as JSON body.
      jsonBody = input.args;
    }

    const timeoutMs = Math.max(1_000, Math.min(CUSTOM_TOOL_HTTP_TIMEOUT_MAX_MS, Math.floor(input.timeoutMs ?? CUSTOM_TOOL_HTTP_TIMEOUT_DEFAULT_MS)));
    const res = await guardedHttpRequest(finalUrl.toString(), {
      method: input.method,
      headers: mergedHeaders,
      ...(jsonBody !== undefined ? { json: jsonBody } : rawBody !== undefined ? { body: rawBody, contentType: bodyContentType } : {}),
      timeoutMs,
    });

    const latencyMs = Date.now() - t0;
    let outputText = res.text;
    if (input.responsePath && /json/i.test(res.contentType || 'json')) {
      try {
        const parsed = JSON.parse(res.text);
        const extracted = extractResponsePath(parsed, input.responsePath);
        outputText = extracted === undefined
          ? `(responsePath "${input.responsePath}" was not found in JSON response)`
          : (typeof extracted === 'string' ? extracted : JSON.stringify(extracted, null, 1));
      } catch {
        // Non-JSON body; return scrubbed raw body below.
      }
    } else if (/json/i.test(res.contentType)) {
      try {
        outputText = JSON.stringify(JSON.parse(res.text), null, 1);
      } catch { /* keep raw */ }
    }

    const scrubbed = clampOutput(scrubSecrets(outputText, secrets));
    if (res.status < 200 || res.status >= 300) {
      return {
        ok: false,
        status: res.status,
        latencyMs,
        output: scrubbed,
        error: `HTTP ${res.status}: ${scrubbed.slice(0, 400)}`,
      };
    }
    return { ok: true, status: res.status, latencyMs, output: scrubbed };
  } catch (err) {
    const e = toMcpClientError(err);
    const msg = scrubSecrets(e.message, secrets);
    return { ok: false, latencyMs: Date.now() - t0, output: '', error: msg };
  }
}

// ── 2. Isolated Worker + VM JavaScript Custom Tool Runner ────────────────────

/** Validate JS tool syntax synchronously at creation/update time before persisting. */
export function validateJavaScriptCustomToolSyntax(code: string): { ok: true } | { ok: false; error: string } {
  const src = String(code ?? '').trim();
  if (!src) return { ok: false, error: 'JavaScript tool code cannot be empty.' };
  try {
    // Wrap inside an IIFE the same way the worker compiles it so `return` at top level works.
    new vm.Script(`(function(args) {\n${src}\n})`, { filename: 'custom-tool.js' });
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: `JavaScript syntax error: ${String(err?.message ?? err).slice(0, 300)}` };
  }
}

const JS_WORKER_BOOTSTRAP = `
const { parentPort, workerData } = require('node:worker_threads');
const vm = require('node:vm');

(function main() {
  // Defense-in-depth: strip network globals from the worker's own outer globalThis
  // before compiling or running any user code.
  for (const key of ['fetch', 'WebSocket', 'XMLHttpRequest', 'Request', 'Response', 'Headers', 'FormData', 'EventSource']) {
    try {
      Object.defineProperty(globalThis, key, { value: undefined, writable: false, configurable: false });
    } catch {
      try { delete globalThis[key]; } catch { /* ignore */ }
    }
  }

  const { code, argsJson, timeoutMs } = workerData;
  try {
    // Pass ZERO outer-realm functions or objects into vm.createContext — only a primitive string
    // on a null-prototype object, immediately consumed and deleted inside the VM realm.
    const sandbox = Object.assign(Object.create(null), {
      __rawArgsJson: String(argsJson ?? '{}'),
    });
    const ctx = vm.createContext(sandbox, {
      codeGeneration: { strings: false, wasm: false },
      microtaskMode: 'afterEvaluate',
    });
    const script = new vm.Script(
      '(function() {' +
        '"use strict";' +
        'const __raw = String(globalThis.__rawArgsJson ?? "{}");' +
        'delete globalThis.__rawArgsJson;' +
        'const __stringify = JSON.stringify;' +
        'const __parse = JSON.parse;' +
        'const __logs = [];' +
        'const __fmt = (a) => {' +
          'const parts = [];' +
          'for (let i = 0; i < a.length; i++) {' +
            'const x = a[i];' +
            'if (typeof x === "string") { parts.push(x); continue; }' +
            'try { const s = __stringify(x); parts.push(s === undefined ? "undefined" : s); } catch { parts.push(String(x)); }' +
          '}' +
          'return parts.join(" ");' +
        '};' +
        'const __pushLog = (line) => { if (__logs.length < 200) __logs.push(String(line).slice(0, 2000)); };' +
        'const console = Object.freeze({' +
          'log: (...a) => __pushLog(__fmt(a)),' +
          'warn: (...a) => __pushLog("[warn] " + __fmt(a)),' +
          'error: (...a) => __pushLog("[error] " + __fmt(a))' +
        '});' +
        'const args = __parse(__raw);' +
        'try {' +
          'const __userFn = function(args) {\\n' + code + '\\n; if (typeof run === "function") return run(args); };' +
          'const __res = __userFn(args);' +
          'return __stringify({ ok: true, hasResult: __res !== undefined, result: __res === undefined ? null : __res, logs: __logs });' +
        '} catch (err) {' +
          'const name = err && typeof err === "object" && typeof err.name === "string" ? err.name : "";' +
          'const message = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);' +
          'const full = name && name !== "Error" && !message.startsWith(name) ? name + ": " + message : message;' +
          'return __stringify({ ok: false, error: full.slice(0, 600), logs: __logs });' +
        '}' +
      '})()',
      { filename: 'custom-tool.js' },
    );
    const outJson = script.runInContext(ctx, { timeout: timeoutMs });
    parentPort.postMessage({ ok: true, outJson: String(outJson ?? '') });
  } catch (err) {
    parentPort.postMessage({ ok: false, error: String(err && err.message ? err.message : err).slice(0, 600) });
  }
})();
`;

/**
 * Execute a custom JS tool inside an isolated `worker_threads` Worker with:
 *   - `env: {}` (zero host secrets / credentials in the worker)
 *   - `resourceLimits` (48 MB old-gen heap cap — OOM kills only the worker)
 *   - locked-down `node:vm` realm (`codeGeneration: { strings: false, wasm: false }`)
 *   - hard `worker.terminate()` wall-clock kill
 */
export async function runJavaScriptCustomTool(input: {
  code: string;
  args: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<CustomToolRunOutput> {
  const t0 = Date.now();
  const timeoutMs = Math.max(100, Math.min(CUSTOM_TOOL_JS_TIMEOUT_MAX_MS, Math.floor(input.timeoutMs ?? CUSTOM_TOOL_JS_TIMEOUT_DEFAULT_MS)));
  let argsJson: string;
  try {
    argsJson = JSON.stringify(input.args ?? {});
  } catch {
    return { ok: false, latencyMs: Date.now() - t0, output: '', error: 'Tool arguments could not be serialized to JSON.' };
  }
  if (Buffer.byteLength(argsJson, 'utf8') > CUSTOM_TOOL_PYTHON_ARGS_MAX_BYTES) {
    return { ok: false, latencyMs: Date.now() - t0, output: '', error: 'Tool arguments exceeded 64 KB limit.' };
  }

  return new Promise<CustomToolRunOutput>((resolve) => {
    let settled = false;
    let worker: Worker;
    try {
      worker = new Worker(JS_WORKER_BOOTSTRAP, {
        eval: true,
        env: {},
        workerData: { code: input.code, argsJson, timeoutMs },
        resourceLimits: {
          maxOldGenerationSizeMb: 48,
          maxYoungGenerationSizeMb: 16,
          stackSizeMb: 4,
        },
      });
    } catch (err: any) {
      resolve({ ok: false, latencyMs: Date.now() - t0, output: '', error: `Could not start JS sandbox worker: ${String(err?.message ?? err).slice(0, 300)}` });
      return;
    }

    const finish = (res: CustomToolRunOutput) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate().catch(() => undefined);
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, latencyMs: Date.now() - t0, output: '', error: `JavaScript custom tool exceeded ${timeoutMs} ms timeout and was terminated.` });
    }, timeoutMs + 250);
    (timer as any).unref?.();

    worker.on('message', (msg: { ok: boolean; outJson?: string; error?: string }) => {
      const latencyMs = Date.now() - t0;
      if (!msg.ok) {
        finish({ ok: false, latencyMs, output: '', error: msg.error || 'JavaScript execution failed.' });
        return;
      }
      try {
        const parsed = JSON.parse(msg.outJson || '{}') as {
          ok?: boolean;
          hasResult?: boolean;
          result?: unknown;
          error?: string;
          logs?: string[];
        };
        const logBlock = Array.isArray(parsed.logs) && parsed.logs.length ? parsed.logs.join('\n') : '';
        if (parsed.ok === false) {
          finish({
            ok: false,
            latencyMs,
            output: logBlock ? clampOutput(logBlock) : '',
            error: parsed.error || 'JavaScript execution failed.',
          });
          return;
        }
        const rendered = parsed.hasResult
          ? (typeof parsed.result === 'string' ? parsed.result : JSON.stringify(parsed.result, null, 1))
          : '';
        const combined = [logBlock.trim(), rendered].filter(Boolean).join('\n');
        finish({ ok: true, latencyMs, output: clampOutput(combined) });
      } catch (err: any) {
        finish({ ok: false, latencyMs, output: '', error: `Result serialization error: ${String(err?.message ?? err)}` });
      }
    });

    worker.on('error', (err) => {
      finish({ ok: false, latencyMs: Date.now() - t0, output: '', error: String(err?.message ?? err).slice(0, 400) });
    });

    worker.on('exit', (code) => {
      if (!settled) {
        finish({ ok: false, latencyMs: Date.now() - t0, output: '', error: `JavaScript sandbox worker exited unexpectedly (code ${code} — likely out of memory).` });
      }
    });
  });
}

// ── 3. Isolated Python Sandbox Custom Tool Runner ────────────────────────────

/** Wrap user Python tool code with a single bounded base64 JSON-args channel (no env duplication). */
export function buildPythonCustomToolWrapper(code: string, args: Record<string, unknown>): { ok: true; wrapped: string } | { ok: false; error: string } {
  let json = '{}';
  try {
    json = JSON.stringify(args ?? {});
  } catch {
    return { ok: false, error: 'Tool arguments could not be serialized to JSON.' };
  }
  if (Buffer.byteLength(json, 'utf8') > CUSTOM_TOOL_PYTHON_ARGS_MAX_BYTES) {
    return { ok: false, error: 'Tool arguments exceeded 64 KB limit.' };
  }
  const b64 = Buffer.from(json, 'utf8').toString('base64');
  const wrapped = [
    'import base64 as _dg_b64, json as _dg_json',
    `TOOL_ARGS = _dg_json.loads(_dg_b64.b64decode(${JSON.stringify(b64)}).decode("utf-8"))`,
    'args = TOOL_ARGS',
    '# --- custom tool code ---',
    code,
    '# --- auto-invoke run(args) if defined ---',
    'if "run" in globals() and callable(globals()["run"]):',
    '    _dg_res = globals()["run"](TOOL_ARGS)',
    '    if _dg_res is not None:',
    '        print(_dg_res if isinstance(_dg_res, str) else _dg_json.dumps(_dg_res, indent=1, default=str))',
  ].join('\n');
  return { ok: true, wrapped };
}

export async function runPythonCustomTool(input: {
  code: string;
  args: Record<string, unknown>;
  timeoutSec?: number;
  userId: string;
  chatId: string | null;
}): Promise<CustomToolRunOutput> {
  const t0 = Date.now();
  const built = buildPythonCustomToolWrapper(input.code, input.args);
  if (!built.ok) return { ok: false, latencyMs: Date.now() - t0, output: '', error: built.error };

  const timeoutSec = Math.max(1, Math.min(CUSTOM_TOOL_PYTHON_TIMEOUT_MAX_SEC, Math.floor(input.timeoutSec ?? CUSTOM_TOOL_PYTHON_TIMEOUT_DEFAULT_SEC)));
  try {
    const { runPythonTool } = await import('../code-interpreter');
    const chatId = input.chatId || `custom-tool-${input.userId}`;
    const raw = await runPythonTool(
      { code: built.wrapped, timeoutSec },
      {
        userId: input.userId,
        chatId,
        storeOutput: async () => ({ ok: false as const, message: 'Custom tools return text output only.' }),
        attachImage: () => { /* custom tools return structured text output */ },
      },
    );
    const latencyMs = Date.now() - t0;
    const isRefusalOrFail = /^(?:The code interpreter\b|run_python\b|Python (?:failed|was stopped|timed out|exited with code [1-9]))/i.test(raw.trim());
    return {
      ok: !isRefusalOrFail,
      latencyMs,
      output: clampOutput(raw),
      ...(isRefusalOrFail ? { error: raw.slice(0, 400) } : {}),
    };
  } catch (err: any) {
    return { ok: false, latencyMs: Date.now() - t0, output: '', error: String(err?.message ?? err).slice(0, 400) };
  }
}
