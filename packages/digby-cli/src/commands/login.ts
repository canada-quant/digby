/** digby login / digby logout */

import { DigbyApi, ApiError } from '../api';
import {
  DEFAULT_PROFILE_NAME,
  loadConfig,
  saveConfig,
  normalizeUrl,
  maskToken,
  resolveProfileConfig,
  withProfileUpdate,
  removeProfileToken,
} from '../config';
import { Renderer } from '../render';
import { PROTOCOL } from '../version';
import { ask, askHidden, openExternalUrl, readAllStdin, resolveConfigPath, EXIT, type Io } from './common';

export async function loginCommand(
  cmd: { url?: string; token?: string; browser?: boolean; profile?: string; json: boolean; noColor: boolean; verbose: boolean },
  io: Io,
): Promise<number> {
  const render = new Renderer({ out: io.stdout, err: io.stderr, env: io.env, json: cmd.json, noColor: cmd.noColor });
  const file = resolveConfigPath(io);
  const existing = await loadConfig(file);
  const profileName = cmd.profile?.trim() || io.env.DIGBY_PROFILE?.trim() || undefined;
  const profileView = resolveProfileConfig(existing, profileName, io.env);
  const interactive = !!io.stdin.isTTY;

  let rawUrl = cmd.url;
  if (!rawUrl) {
    if (!interactive) {
      if (!profileView.url) { render.error('--url is required without a terminal'); return EXIT.usage; }
      rawUrl = profileView.url;
    } else {
      const answer = (await ask(io, `Digby instance URL${profileView.url ? ` [${profileView.url}]` : ''}: `)).trim();
      rawUrl = answer || profileView.url;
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

  const devUrl = `${url}/account?tab=developer`;
  let openedBrowser = false;
  if (cmd.browser) {
    openedBrowser = await openExternalUrl(devUrl, io);
    if (!cmd.json) {
      if (openedBrowser) render.info(`Opened ${devUrl} in your browser — create an agent token with the code:run scope and paste it below.`);
      else render.line(`Open ${devUrl} in your browser to create an agent token with the ${render.paint('bold', 'code:run')} scope.`);
    }
  }

  let token = cmd.token;
  if (token === '-') token = (await readAllStdin(io)).trim();
  if (!token) {
    if (!interactive) {
      if (cmd.browser) {
        if (cmd.json) render.emitJson({ ok: false, browserUrl: devUrl, openedBrowser, error: '--token is required without a terminal (use --token - to read from stdin)' });
        else render.error(`--token is required without a terminal — open ${devUrl} and pipe the token with --token -`);
        return EXIT.usage;
      }
      render.error('--token is required without a terminal (use --token - to read it from stdin)');
      return EXIT.usage;
    }
    if (!cmd.browser) {
      render.line(`Create an agent token with the ${render.paint('bold', 'code:run')} scope at ${devUrl}`);
    }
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
  const updated = withProfileUpdate(existing, profileName, { url, token });
  await saveConfig(updated, file);
  const savedProfile = profileName || DEFAULT_PROFILE_NAME;
  if (cmd.json) {
    render.emitJson({
      ok: true,
      url,
      user: status.user,
      scopes: status.scopes,
      config: file,
      ...(profileName ? { profile: savedProfile } : {}),
      ...(cmd.browser ? { browserUrl: devUrl, openedBrowser } : {}),
    });
  } else {
    const profTag = profileName && profileName !== DEFAULT_PROFILE_NAME ? ` [profile: ${profileName}]` : '';
    render.success(`Logged in to ${url} as ${status.user.email ?? status.user.id} (token ${maskToken(token)})${profTag}.`);
    render.info(`Saved to ${file} (owner-only).`);
  }
  return EXIT.ok;
}

export async function logoutCommand(cmd: { profile?: string; json: boolean; noColor: boolean }, io: Io): Promise<number> {
  const render = new Renderer({ out: io.stdout, err: io.stderr, env: io.env, json: cmd.json, noColor: cmd.noColor });
  const file = resolveConfigPath(io);
  const existing = await loadConfig(file);
  const profileName = cmd.profile?.trim() || io.env.DIGBY_PROFILE?.trim() || undefined;
  const { next, removed, profile } = removeProfileToken(existing, profileName);
  if (!removed) {
    render.info(profile !== DEFAULT_PROFILE_NAME ? `No saved token for profile "${profile}".` : 'No saved token.');
    return EXIT.ok;
  }
  await saveConfig(next, file);
  if (cmd.json) render.emitJson({ ok: true, config: file, ...(profileName ? { profile } : {}) });
  else render.success(`Removed the saved token${profile !== DEFAULT_PROFILE_NAME ? ` for profile "${profile}"` : ''} from ${file}. (Revoke it in Account → Developer if it may have leaked.)`);
  return EXIT.ok;
}
