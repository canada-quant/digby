/** digby status — config, profile, token, server reachability, protocol, scopes. */

import { DigbyApi, ApiError, type StatusInfo } from '../api';
import { DEFAULT_PROFILE_NAME, loadConfig, resolveCredentials, listProfiles, configMode, modeTooOpen, maskToken } from '../config';
import { Renderer } from '../render';
import { PROTOCOL, VERSION } from '../version';
import { resolveConfigPath, EXIT, type Io } from './common';

export async function statusCommand(cmd: { profile?: string; json: boolean; noColor: boolean }, io: Io): Promise<number> {
  const render = new Renderer({ out: io.stdout, err: io.stderr, env: io.env, json: cmd.json, noColor: cmd.noColor });
  const file = resolveConfigPath(io);
  const config = await loadConfig(file);
  const creds = resolveCredentials(config, io.env, cmd.profile);
  const mode = await configMode(file);
  const profiles = listProfiles(config);
  const report: Record<string, unknown> = {
    cli: VERSION, protocol: PROTOCOL, config: file,
    configMode: mode === null ? null : `0${mode.toString(8)}`,
    ...(creds.profile ? { profile: creds.profile } : {}),
    ...(profiles.length > 1 ? { profiles: profiles.map((p) => p.name) } : {}),
    url: creds.url, urlSource: creds.urlSource, token: maskToken(creds.token), tokenSource: creds.tokenSource,
  };
  let exit: number = EXIT.ok;
  let server: StatusInfo | null = null;
  let problem: string | null = null;
  if (!creds.url || !creds.token) {
    problem = `not logged in — run digby login${cmd.profile ? ` --profile ${cmd.profile}` : ''}`;
    exit = EXIT.auth;
  } else {
    try {
      server = await new DigbyApi(creds.url, creds.token, io.fetch).status();
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      problem = err.status === 401 ? 'the server rejected the token (invalid, revoked or expired)' : err.status === 403 ? `the token cannot use the CLI (${err.message}) — it needs the code:run scope` : err.message;
      exit = err.status === 401 || err.status === 403 ? EXIT.auth : EXIT.failed;
    }
  }
  if (server) {
    report.user = server.user;
    report.scopes = server.scopes;
    report.serverProtocol = server.protocol;
    if (server.protocol !== PROTOCOL) problem = `protocol mismatch: server ${server.protocol}, CLI ${PROTOCOL} — update the older side`;
  }
  report.ok = !problem;
  if (problem) report.problem = problem;
  if (cmd.json) {
    render.emitJson(report);
    return exit;
  }
  const row = (k: string, v: string) => render.line(`${render.paint('dim', k.padEnd(10))} ${v}`);
  row('cli', `${VERSION} (protocol ${PROTOCOL})`);
  row('config', `${file}${mode !== null ? ` (0${mode.toString(8)})` : ''}`);
  if (creds.profile && creds.profile !== DEFAULT_PROFILE_NAME) row('profile', creds.profile);
  row('instance', creds.url ? `${creds.url}${creds.urlSource === 'env' ? ' (DIGBY_URL)' : ''}` : '(not set)');
  row('token', `${maskToken(creds.token)}${creds.tokenSource === 'env' ? ' (DIGBY_TOKEN)' : ''}`);
  if (server) {
    row('user', server.user.email ?? server.user.id);
    row('scopes', server.scopes ? server.scopes.join(', ') : 'full (account session)');
    row('server', `protocol ${server.protocol}`);
  }
  if (modeTooOpen(mode)) render.warn(`${file} is readable by other users — run: chmod 600 ${file}`);
  if (problem) render.error(problem);
  else render.success('Ready.');
  return exit;
}
