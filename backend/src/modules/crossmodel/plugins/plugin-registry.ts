/**
 * ENG-9 — instance plugins: discovery on the server filesystem, the admin's
 * enable list, and the active set the agent loop runs with.
 *
 * TRUST MODEL (docs/PLUGINS.md):
 *   - Plugins come ONLY from DIGBY_PLUGINS_DIR — a directory on the server
 *     that the instance admin controls (in the self-host stack, ./plugins
 *     mounted read-only at /app/plugins). Never from a user upload, a chat, a
 *     repository or a skill: no API writes plugin files.
 *   - A plugin found there is DISABLED until an admin enables it (Admin →
 *     Settings → Plugins). Enabling pins the plugin's DIGEST — sha256 over
 *     every file in its directory — in the instance context store
 *     (['instance','plugins'] / 'config', no migration). A plugin whose files
 *     change afterwards stops running ("changed since enabled") until an admin
 *     enables it again; if the enabled version had a REQUIRED beforeToolCall
 *     hook, every tool call is denied meanwhile (a required check that cannot
 *     run fails closed).
 *   - Hook modules are loaded in-process from exactly the bytes that were
 *     hashed. Symlinks, "..", world-writable files and oversized plugins are
 *     refused.
 *
 * READ PATH: activePlugins() — at most one directory scan + one small store
 * read per process per 30 s; concurrent run starts share it. A store error
 * keeps the last applied set. Unset DIGBY_PLUGINS_DIR ⇒ null without touching
 * the filesystem or the store.
 */

import { promises as fs } from 'fs';
import crypto from 'crypto';
import path from 'path';
import Module from 'module';
import logger from '../../../utils/logger';
import { AppError } from '../../../middleware/app-error';
import { storeGet, storePut } from '../memory/context-store';
import { pluginsDir } from './plugins-env';
import {
  PLUGIN_MANIFEST_FILE, PLUGIN_MANIFEST_MAX_BYTES, HOOK_ORDER_DEFAULT, HOOK_TIMEOUT_DEFAULT_MS,
  parsePluginManifestText, type PluginManifest, type HookPoint,
} from './plugin-manifest';
import type { LoadedHook } from './plugin-hooks';
import { pluginToolExposedName } from './plugin-tool-names';

export const PLUGINS_STORE_NS = ['instance', 'plugins'];
export const PLUGINS_STORE_KEY = 'config';
export const MAX_PLUGINS = 32;
export const MAX_FILES_PER_PLUGIN = 64;
export const MAX_PLUGIN_BYTES = 2 * 1024 * 1024;
export const MAX_PLUGIN_DEPTH = 4;
const CACHE_TTL_MS = 30_000;

export interface DiscoveredPlugin {
  /** The directory's name (must equal manifest.name). */
  dirName: string;
  dir: string;
  manifest: PluginManifest | null;
  errors: string[];
  /** sha256 over every file of the plugin (null when it could not be read). */
  digest: string | null;
  /** The bytes of each declared hook module (relative path → source), read once for the digest. */
  sources: Map<string, Buffer>;
}

export interface PluginDiscovery {
  plugins: DiscoveredPlugin[];
  rootError: string | null;
  /** Directory entries skipped because the cap was reached. */
  skipped: number;
}

interface StoredEnabled { name: string; digest: string; required: boolean; at: string | null; by: string | null }
interface StoredPlugins { enabled: StoredEnabled[]; updatedAt: string | null; updatedBy: string | null }

function normalizeStored(row: unknown): StoredPlugins {
  const r = (row && typeof row === 'object' ? row : {}) as Record<string, unknown>;
  const enabled: StoredEnabled[] = [];
  for (const e of Array.isArray(r.enabled) ? r.enabled : []) {
    if (!e || typeof e !== 'object') continue;
    const x = e as Record<string, unknown>;
    if (typeof x.name !== 'string' || typeof x.digest !== 'string') continue;
    enabled.push({
      name: x.name, digest: x.digest, required: x.required === true,
      at: typeof x.at === 'string' ? x.at : null, by: typeof x.by === 'string' ? x.by : null,
    });
  }
  return {
    enabled,
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : null,
    updatedBy: typeof r.updatedBy === 'string' ? r.updatedBy : null,
  };
}

async function readStored(): Promise<StoredPlugins> {
  return normalizeStored(await storeGet<Record<string, unknown>>(PLUGINS_STORE_NS, PLUGINS_STORE_KEY));
}

async function writeStored(s: StoredPlugins): Promise<void> {
  // An array, not a map: jsonb does not keep object key order.
  await storePut(PLUGINS_STORE_NS, PLUGINS_STORE_KEY, { enabled: s.enabled, updatedAt: s.updatedAt, updatedBy: s.updatedBy } as unknown as Record<string, unknown>);
}

// ── Discovery ────────────────────────────────────────────────────────────────

/** Every regular file under `dir` (relative POSIX paths, sorted); symlinks and oversize are errors. */
async function listPluginFiles(dir: string): Promise<{ files: string[]; error: string | null }> {
  const files: string[] = [];
  let total = 0;
  const walk = async (rel: string, depth: number): Promise<string | null> => {
    if (depth > MAX_PLUGIN_DEPTH) return `nested deeper than ${MAX_PLUGIN_DEPTH} directories`;
    const entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) return `${r} is a symbolic link (not allowed inside a plugin)`;
      if (e.isDirectory()) {
        const err = await walk(r, depth + 1);
        if (err) return err;
        continue;
      }
      if (!e.isFile()) return `${r} is not a regular file`;
      const st = await fs.lstat(path.join(dir, r));
      if (st.mode & 0o002) return `${r} is world-writable — fix its permissions`;
      total += st.size;
      files.push(r);
      if (files.length > MAX_FILES_PER_PLUGIN) return `more than ${MAX_FILES_PER_PLUGIN} files`;
      if (total > MAX_PLUGIN_BYTES) return `larger than ${MAX_PLUGIN_BYTES / (1024 * 1024)} MB`;
    }
    return null;
  };
  const error = await walk('', 0);
  return { files, error };
}

async function inspectPlugin(root: string, dirName: string): Promise<DiscoveredPlugin | null> {
  const dir = path.join(root, dirName);
  const manifestPath = path.join(dir, PLUGIN_MANIFEST_FILE);
  let mst;
  try {
    mst = await fs.lstat(manifestPath);
  } catch {
    return null; // no manifest ⇒ not a plugin (e.g. an "examples" folder) — skipped silently
  }
  const out: DiscoveredPlugin = { dirName, dir, manifest: null, errors: [], digest: null, sources: new Map() };
  if (!mst.isFile()) { out.errors.push(`${PLUGIN_MANIFEST_FILE} must be a regular file`); return out; }
  if (mst.size > PLUGIN_MANIFEST_MAX_BYTES) { out.errors.push(`${PLUGIN_MANIFEST_FILE} is larger than ${PLUGIN_MANIFEST_MAX_BYTES / 1024} KB`); return out; }
  const dst = await fs.lstat(dir);
  if (dst.mode & 0o002) { out.errors.push('the plugin directory is world-writable — fix its permissions'); return out; }

  const listing = await listPluginFiles(dir);
  if (listing.error) { out.errors.push(listing.error); return out; }
  const hash = crypto.createHash('sha256');
  const bytesOf = new Map<string, Buffer>();
  for (const rel of listing.files) {
    const buf = await fs.readFile(path.join(dir, rel));
    bytesOf.set(rel, buf);
    hash.update(`${rel}\0${buf.length}\0`);
    hash.update(buf);
  }
  const manifestBytes = bytesOf.get(PLUGIN_MANIFEST_FILE);
  if (!manifestBytes) { out.errors.push(`${PLUGIN_MANIFEST_FILE} could not be read`); return out; }
  const parsed = parsePluginManifestText(manifestBytes.toString('utf8'));
  if (!parsed.ok) { out.errors.push(...parsed.errors); return out; }
  if (parsed.manifest.name !== dirName) {
    out.errors.push(`the manifest's name ("${parsed.manifest.name}") must equal the directory name ("${dirName}")`);
    return out;
  }
  for (const h of parsed.manifest.hooks ?? []) {
    const src = bytesOf.get(h.module);
    if (!src) { out.errors.push(`hook ${h.point}: ${h.module} is not a file inside the plugin`); continue; }
    out.sources.set(h.module, src);
  }
  if (out.errors.length) return out;
  out.manifest = parsed.manifest;
  out.digest = hash.digest('hex');
  return out;
}

/** Scan the plugin directory: every sub-directory holding a digby-plugin.json, sorted by name. */
export async function discoverPlugins(root: string): Promise<PluginDiscovery> {
  let real: string;
  try {
    real = await fs.realpath(root);
    const st = await fs.stat(real);
    if (!st.isDirectory()) return { plugins: [], rootError: `${root} is not a directory`, skipped: 0 };
  } catch {
    return { plugins: [], rootError: `${root} does not exist on this server`, skipped: 0 };
  }
  const entries = (await fs.readdir(real, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && !e.name.startsWith('.')) // a symlinked directory is not followed
    .map((e) => e.name)
    .sort();
  const plugins: DiscoveredPlugin[] = [];
  let skipped = 0;
  for (const name of entries) {
    let p: DiscoveredPlugin | null;
    try {
      p = await inspectPlugin(real, name);
    } catch (err: any) {
      p = { dirName: name, dir: path.join(real, name), manifest: null, errors: [`could not be read (${String(err?.code ?? err?.message ?? err)})`], digest: null, sources: new Map() };
    }
    if (!p) continue;
    if (plugins.length >= MAX_PLUGINS) { skipped += 1; continue; }
    plugins.push(p);
  }
  return { plugins, rootError: null, skipped };
}

// ── Loading hook functions ──────────────────────────────────────────────────

/**
 * Compile one hook module from the HASHED bytes (not a second read from disk)
 * as a CommonJS module rooted in the plugin directory. Anything it require()s
 * resolves through Node as usual (those files are covered by the digest too).
 */
function compileModule(filename: string, source: Buffer): any {
  const M = Module as any;
  const m = new M(filename, module);
  m.filename = filename;
  m.paths = M._nodeModulePaths(path.dirname(filename));
  m._compile(source.toString('utf8'), filename);
  return m.exports;
}

/** Load a valid plugin's hook functions. Throws an Error naming the first problem. */
export function loadHookFunctions(p: DiscoveredPlugin): LoadedHook[] {
  if (!p.manifest) throw new Error('the plugin is not valid');
  const exportsOf = new Map<string, any>();
  const hooks: LoadedHook[] = [];
  (p.manifest.hooks ?? []).forEach((h, seq) => {
    let mod = exportsOf.get(h.module);
    if (mod === undefined) {
      const src = p.sources.get(h.module);
      if (!src) throw new Error(`hook ${h.point}: ${h.module} was not read`);
      try {
        mod = compileModule(path.join(p.dir, h.module), src);
      } catch (err: any) {
        throw new Error(`hook ${h.point}: loading ${h.module} failed (${String(err?.message ?? err).slice(0, 200)})`);
      }
      exportsOf.set(h.module, mod);
    }
    const fn = mod?.[h.export] ?? mod?.default?.[h.export];
    if (typeof fn !== 'function') throw new Error(`hook ${h.point}: ${h.module} does not export a function named "${h.export}"`);
    hooks.push({
      plugin: p.manifest!.name, point: h.point as HookPoint, module: h.module, exportName: h.export,
      required: h.required === true, timeoutMs: h.timeoutMs ?? HOOK_TIMEOUT_DEFAULT_MS, order: h.order ?? HOOK_ORDER_DEFAULT, seq, fn,
    });
  });
  return hooks;
}

/** A required check that cannot load: every tool call is denied (fail-closed) until an admin acts. */
function unavailableRequiredHook(plugin: string, why: string): LoadedHook {
  return {
    plugin, point: 'beforeToolCall', module: PLUGIN_MANIFEST_FILE, exportName: '(unavailable)', required: true,
    timeoutMs: HOOK_TIMEOUT_DEFAULT_MS, order: -1, seq: 0,
    fn: () => { throw new Error(`the plugin is enabled but ${why} — an admin must re-enable or disable it in Admin → Settings → Plugins`); },
  };
}

// ── The active set (run path) ───────────────────────────────────────────────

export interface ActivePlugin {
  manifest: PluginManifest;
  dir: string;
  digest: string;
  hooks: LoadedHook[];
}

export interface ActivePluginSet {
  plugins: ActivePlugin[];
  /** Hooks standing in for enabled REQUIRED plugins that cannot load (they deny every call). */
  blockingHooks: LoadedHook[];
  problems: string[];
}

const EMPTY_SET: ActivePluginSet = Object.freeze({ plugins: [], blockingHooks: [], problems: [] }) as ActivePluginSet;
const loaded = new Map<string, LoadedHook[]>(); // `${name}@${digest}` → hooks (a changed plugin gets a new key)
let cache: { at: number; dir: string; set: ActivePluginSet } | null = null;
let inFlight: Promise<ActivePluginSet> | null = null;

/** Test hook: forget the cached set and the loaded modules. */
export function clearPluginCache(): void {
  cache = null;
  inFlight = null;
  loaded.clear();
}

async function computeActive(root: string): Promise<ActivePluginSet> {
  const { plugins, rootError } = await discoverPlugins(root);
  if (rootError) logger.warn(`plugins: ${rootError} (DIGBY_PLUGINS_DIR) — no plugin can run`);
  // The enable list is read even when nothing is installed: an enabled REQUIRED
  // check whose folder (or the whole directory) disappeared must still block.
  let stored: StoredPlugins;
  try {
    stored = await readStored();
  } catch (err: any) {
    logger.warn(`plugins: reading the enable list failed (${err?.message ?? err}) — keeping the last applied plugin set`);
    return cache?.set ?? EMPTY_SET;
  }
  if (!stored.enabled.length) return EMPTY_SET;
  const out: ActivePluginSet = { plugins: [], blockingHooks: [], problems: [] };
  for (const e of stored.enabled) {
    const p = plugins.find((x) => x.dirName === e.name);
    let why: string | null = null;
    if (!p) why = 'its directory is gone';
    else if (!p.manifest || !p.digest) why = `it is no longer valid (${p.errors[0] ?? 'unreadable'})`;
    else if (p.digest !== e.digest) why = 'its files changed since an admin enabled it';
    if (!why) {
      const key = `${e.name}@${p!.digest}`;
      let hooks = loaded.get(key);
      if (!hooks) {
        try {
          hooks = loadHookFunctions(p!);
          loaded.set(key, hooks);
        } catch (err: any) {
          why = `its hooks failed to load (${String(err?.message ?? err).slice(0, 200)})`;
        }
      }
      if (hooks && !why) {
        out.plugins.push({ manifest: p!.manifest!, dir: p!.dir, digest: p!.digest!, hooks });
        continue;
      }
    }
    out.problems.push(`${e.name}: ${why}`);
    logger.warn(`plugins: "${e.name}" is enabled but not running — ${why}${e.required ? ' (it has a REQUIRED tool-call check: every tool call is denied until an admin acts)' : ''}`);
    if (e.required) out.blockingHooks.push(unavailableRequiredHook(e.name, why!));
  }
  return out;
}

/**
 * The plugins new runs use (null when DIGBY_PLUGINS_DIR is unset). Never
 * throws; a scan error yields an empty set with a logged reason.
 */
export async function activePlugins(): Promise<ActivePluginSet | null> {
  const root = pluginsDir();
  if (!root) return null;
  if (cache && cache.dir === root && Date.now() - cache.at < CACHE_TTL_MS) return cache.set;
  if (!inFlight) {
    inFlight = computeActive(root)
      .catch((err: any) => {
        logger.warn(`plugins: scanning ${root} failed (${err?.message ?? err}) — keeping the last applied plugin set`);
        return cache?.set ?? EMPTY_SET;
      })
      .then((set) => { cache = { at: Date.now(), dir: root, set }; return set; })
      .finally(() => { inFlight = null; });
  }
  return inFlight;
}

// ── Admin surface ────────────────────────────────────────────────────────────

export type PluginStatus = 'enabled' | 'disabled' | 'changed' | 'invalid' | 'missing';

export interface PluginAdminEntry {
  name: string;
  version: string | null;
  description: string | null;
  status: PluginStatus;
  errors: string[];
  digest: string | null;
  enabledAt: string | null;
  enabledBy: string | null;
  hooks: Array<{ point: HookPoint; module: string; export: string; required: boolean; timeoutMs: number; order: number }>;
  tools: Array<{ name: string; exposedName: string; kind: 'prompt' | 'mcp'; readOnly: boolean; description: string; endpoint: string | null }>;
}

export interface PluginsAdminView {
  /** DIGBY_PLUGINS_DIR is set on this server. */
  configured: boolean;
  dir: string | null;
  rootError: string | null;
  plugins: PluginAdminEntry[];
  /** Enabled plugins that are not running right now (changed / gone / failing). */
  problems: string[];
  updatedAt: string | null;
  updatedBy: string | null;
}

/** The endpoint shown to the admin: origin + path only (a query string may carry a token). */
function endpointLabel(url: string): string {
  try { const u = new URL(url); return `${u.origin}${u.pathname}`; } catch { return ''; }
}

function entryFor(p: DiscoveredPlugin, enabled: StoredEnabled | undefined): PluginAdminEntry {
  const m = p.manifest;
  const status: PluginStatus = !m || !p.digest ? 'invalid' : !enabled ? 'disabled' : enabled.digest === p.digest ? 'enabled' : 'changed';
  return {
    name: m?.name ?? p.dirName,
    version: m?.version ?? null,
    description: m?.description ?? null,
    status,
    errors: p.errors,
    digest: p.digest,
    enabledAt: enabled?.at ?? null,
    enabledBy: enabled?.by ?? null,
    hooks: (m?.hooks ?? []).map((h) => ({
      point: h.point as HookPoint, module: h.module, export: h.export, required: h.required === true,
      timeoutMs: h.timeoutMs ?? HOOK_TIMEOUT_DEFAULT_MS, order: h.order ?? HOOK_ORDER_DEFAULT,
    })),
    tools: (m?.tools ?? []).map((t) => ({
      name: t.name, exposedName: pluginToolExposedName(m!.name, t.name), kind: t.kind,
      readOnly: t.kind === 'prompt' ? true : t.readOnly === true, description: t.description,
      endpoint: t.kind === 'mcp' ? endpointLabel(t.endpoint.url) : null,
    })),
  };
}

/** The admin view — always a FRESH scan (and it refreshes the run-path cache). */
export async function getPluginsAdminView(): Promise<PluginsAdminView> {
  const root = pluginsDir();
  if (!root) return { configured: false, dir: null, rootError: null, plugins: [], problems: [], updatedAt: null, updatedBy: null };
  const [discovery, stored] = await Promise.all([discoverPlugins(root), readStored()]);
  const plugins = discovery.plugins.map((p) => entryFor(p, stored.enabled.find((e) => e.name === p.dirName)));
  for (const e of stored.enabled) {
    if (plugins.some((p) => p.name === e.name)) continue;
    plugins.push({ name: e.name, version: null, description: null, status: 'missing', errors: ['enabled, but its directory is no longer in the plugin directory'], digest: null, enabledAt: e.at, enabledBy: e.by, hooks: [], tools: [] });
  }
  cache = null; // the next run start re-reads (and picks up a change made on disk)
  const set = await activePlugins();
  return {
    configured: true,
    dir: root,
    rootError: discovery.rootError ?? (discovery.skipped ? `only the first ${MAX_PLUGINS} plugins are read (${discovery.skipped} skipped)` : null),
    plugins,
    problems: set?.problems ?? [],
    updatedAt: stored.updatedAt,
    updatedBy: stored.updatedBy,
  };
}

/**
 * Enable (pin the plugin's current digest, after loading its hooks once to
 * prove they load) or disable a plugin. 409 when plugins are off on this
 * server, 404 for an unknown plugin, 400 for one that is invalid or whose
 * hooks do not load — nothing is written then.
 */
export async function setPluginEnabled(name: string, enabled: boolean, by: string | null): Promise<PluginsAdminView> {
  const root = pluginsDir();
  if (!root) throw new AppError(409, 'Plugins are off on this server: set DIGBY_PLUGINS_DIR (see docs/PLUGINS.md).');
  const stored = await readStored();
  const now = new Date().toISOString();
  if (!enabled) {
    if (!stored.enabled.some((e) => e.name === name)) return getPluginsAdminView();
    await writeStored({ enabled: stored.enabled.filter((e) => e.name !== name), updatedAt: now, updatedBy: by });
    clearPluginCache();
    logger.info(`plugins: "${name}" disabled by ${by ?? 'an admin'}`);
    return getPluginsAdminView();
  }
  const { plugins } = await discoverPlugins(root);
  const p = plugins.find((x) => x.dirName === name);
  if (!p) throw new AppError(404, `No plugin named "${name}" in the plugin directory.`);
  if (!p.manifest || !p.digest) throw new AppError(400, `Plugin "${name}" is not valid: ${p.errors.join('; ')}`);
  try {
    loadHookFunctions(p);
  } catch (err: any) {
    throw new AppError(400, `Plugin "${name}" cannot be enabled: ${String(err?.message ?? err)}`);
  }
  const required = (p.manifest.hooks ?? []).some((h) => h.point === 'beforeToolCall' && h.required === true);
  const entry: StoredEnabled = { name, digest: p.digest, required, at: now, by };
  await writeStored({ enabled: [...stored.enabled.filter((e) => e.name !== name), entry], updatedAt: now, updatedBy: by });
  clearPluginCache();
  logger.info(`plugins: "${name}" ${p.manifest.version} enabled by ${by ?? 'an admin'} (digest ${p.digest.slice(0, 12)})`);
  return getPluginsAdminView();
}
