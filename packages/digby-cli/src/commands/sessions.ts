/** digby sessions — list the caller's coding sessions (local-checkout ones carry a "client" badge). */

import { Renderer } from '../render';
import { connect, relTime, EXIT, type Io } from './common';

export async function sessionsCommand(cmd: { profile?: string; json: boolean; noColor: boolean; limit: number; localOnly: boolean }, io: Io): Promise<number> {
  const render = new Renderer({ out: io.stdout, err: io.stderr, env: io.env, json: cmd.json, noColor: cmd.noColor });
  const { api } = await connect(io, { profile: cmd.profile });
  const { sessions } = await api.listSessions({ limit: cmd.limit, local: cmd.localOnly });
  if (cmd.json) {
    render.emitJson({ sessions });
    return EXIT.ok;
  }
  if (!sessions.length) {
    render.info(cmd.localOnly ? 'No local-checkout sessions yet. Start one with: digby code --local' : 'No coding sessions yet. Start one with: digby code --local');
    return EXIT.ok;
  }
  const rows = sessions.map((s) => ({
    id: s.id.slice(0, 8),
    status: s.status,
    mode: s.permissionMode,
    where: s.clientWorkspace ? 'client' : (s.folder?.name ?? ''),
    updated: relTime(s.updatedAt),
    title: s.title,
    client: !!s.clientWorkspace,
    root: s.clientWorkspace?.root ?? '',
  }));
  const w = {
    id: 8,
    status: Math.max(6, ...rows.map((r) => r.status.length)),
    mode: 4,
    where: Math.min(24, Math.max(5, ...rows.map((r) => r.where.length))),
    updated: Math.max(7, ...rows.map((r) => r.updated.length)),
  };
  render.line(render.paint('dim', `${'ID'.padEnd(w.id)}  ${'STATUS'.padEnd(w.status)}  ${'MODE'.padEnd(w.mode)}  ${'WHERE'.padEnd(w.where)}  ${'UPDATED'.padEnd(w.updated)}  TITLE`));
  for (const r of rows) {
    const where = r.where.length > w.where ? `${r.where.slice(0, w.where - 1)}…` : r.where.padEnd(w.where);
    const whereCell = r.client ? render.paint('cyan', where) : where;
    const status = r.status === 'running' ? render.paint('green', r.status.padEnd(w.status)) : r.status === 'error' ? render.paint('red', r.status.padEnd(w.status)) : r.status.padEnd(w.status);
    render.line(`${r.id}  ${status}  ${r.mode.padEnd(w.mode)}  ${whereCell}  ${r.updated.padEnd(w.updated)}  ${r.title}${r.client && r.root ? render.paint('dim', `  (${r.root})`) : ''}`);
  }
  render.info('Resume with: digby sessions resume <id> [--local [path]]');
  return EXIT.ok;
}
