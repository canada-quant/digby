/** digby login / digby logout */

import { DigbyApi, ApiError } from '../api';
import { configPath, loadConfig, saveConfig, normalizeUrl, maskToken } from '../config';
import { Renderer } from '../render';
import { PROTOCOL } from '../version';
import { ask, askHidden, readAllStdin, EXIT, type Io } from './common';

export async function loginCommand(cmd: { url?: string; token?: string; json: boolean; noColor: boolean; verbose: boolean }, io: Io): Promise<number> {
  const render = new Renderer({ out: io.stdout, err: io.stderr, env: io.env, json: cmd.json, noColor: cmd.noColor });
  const file = io.configFile ?? configPath();
  const existing = await loadConfig(file);
  const interactive = !!io.stdin.isTTY;

  let rawUrl = cmd.url;
  if (!rawUrl) {
    if (!interactive) {
      if (!existing.url) { render.error('--url is required without a terminal'); return EXIT.usage; }
      rawUrl = existing.url;
    } else {
      const answer = (await ask(io, `Digby instance URL${existing.url ? ` [${existing.url}]` : ''}: `)).trim();
      rawUrl = answer || existing.url;
    }
  }
  if (!rawUrl) { render.error('an instance URL is required'); return EXIT.usage; }
  let url: string;
  try {
    url = normalizeUrl(rawUrl);
  } catch (err: any) {
    render.error(err.message);
    return EXIT.usage;
  }

  let token = cmd.token;
  if (token === '-') token = (await readAllStdin(io)).trim();
  if (!token) {
    if (!interactive) { render.error('--token is required without a terminal (use --token - to read it from stdin)'); return EXIT.usage; }
    render.line(`Create an agent token with the ${render.paint('bold', 'code:run')} scope at ${url}/crossmodel/account?tab=developer`);
    token = await askHidden(io, 'Agent token (dgt_…): ');
  }
  if (!token) { render.error('a token is required'); return EXIT.usage; }

  let status;
  try {
    status = await new DigbyApi(url, token, io.fetch).status();
  } catch (err) {
    if (err instanceof ApiError) {
      render.error(err.status === 401 ? 'the server rejected this token (invalid, revoked or expired)' : err.status === 403 ? `the token cannot use the CLI: ${err.message} (it needs the code:run scope)` : err.message);
      return err.status === 401 || err.status === 403 ? EXIT.auth : EXIT.failed;
    }
    throw err;
  }
  if (status.protocol !== PROTOCOL) render.warn(`the server speaks CLI protocol ${status.protocol}, this CLI speaks ${PROTOCOL} — update one of them`);
  await saveConfig({ ...existing, url, token }, file);
  if (cmd.json) {
    render.emitJson({ ok: true, url, user: status.user, scopes: status.scopes, config: file });
  } else {
    render.success(`Logged in to ${url} as ${status.user.email ?? status.user.id} (token ${maskToken(token)}).`);
    render.info(`Saved to ${file} (owner-only).`);
  }
  return EXIT.ok;
}

export async function logoutCommand(cmd: { json: boolean; noColor: boolean }, io: Io): Promise<number> {
  const render = new Renderer({ out: io.stdout, err: io.stderr, env: io.env, json: cmd.json, noColor: cmd.noColor });
  const file = io.configFile ?? configPath();
  const existing = await loadConfig(file);
  if (!existing.token) {
    render.info('No saved token.');
    return EXIT.ok;
  }
  const { token: _drop, ...rest } = existing;
  void _drop;
  await saveConfig(rest, file);
  if (cmd.json) render.emitJson({ ok: true, config: file });
  else render.success(`Removed the saved token from ${file}. (Revoke it in Account → Developer if it may have leaked.)`);
  return EXIT.ok;
}
