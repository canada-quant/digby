/**
 * One TURN of a session: queue the run, attach to its stream, render it, answer
 * approvals / questions inline, and — in local mode — execute the server's
 * workspace ops on this machine and post the replies.
 *
 * Local-mode rules this file enforces on the client side:
 *  - an op is executed only when this process opted into --local AND the op is
 *    addressed to this process's clientId, and only once (a replayed op after a
 *    reconnect is never re-run);
 *  - Ctrl-C (the abort signal) stops the run on the server AND kills every
 *    local command in flight;
 *  - if the stream cannot be re-established, everything local is killed and the
 *    turn ends — nothing keeps running on this machine without a connection.
 */

import { ApiError, type DigbyApi, type ClientBinding } from './api';
import type { Renderer } from './render';
import type { Approver } from './approvals';
import type { LocalExecutor, OpRequest, OpReply } from './local/executor';
import type { RunEvent } from './sse';

export interface LocalContext {
  executor: LocalExecutor;
  binding: ClientBinding;
}

export interface TurnOptions {
  api: DigbyApi;
  sessionId: string;
  message: string;
  render: Renderer;
  approver: Approver;
  local?: LocalContext;
  signal?: AbortSignal;
  /** Reconnect attempts after a dropped stream (default 5, ~1s apart, growing). */
  maxReconnects?: number;
  reconnectDelayMs?: number;
}

export type TurnStatus = 'complete' | 'error' | 'stopped' | 'disconnected';

export interface TurnResult {
  ok: boolean;
  status: TurnStatus;
  message?: string;
  opsExecuted: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function runTurn(o: TurnOptions): Promise<TurnResult> {
  const { api, sessionId, render, approver, local } = o;
  render.startTurn();
  try {
    await api.startRun(sessionId, o.message, local?.binding);
  } catch (err) {
    if (err instanceof ApiError) return { ok: false, status: 'error', message: err.message, opsExecuted: 0 };
    throw err;
  }

  const handledOps = new Set<string>();
  const handledApprovals = new Set<string>();
  const handledQuestions = new Set<string>();
  const inFlight = new Set<Promise<void>>();
  let opsExecuted = 0;
  let lastEventId: string | undefined;
  let terminal: { status: TurnStatus; message?: string } | null = null;
  let stopRequested = false;
  let stopGrace: ReturnType<typeof setTimeout> | undefined;
  const streamAbort = new AbortController();

  const onAbort = () => {
    if (stopRequested) return;
    stopRequested = true;
    local?.executor.killAll();
    render.line(render.paint('yellow', 'Stopping the run…'));
    void api.stop(sessionId).catch((err) => render.warn(`could not stop the run: ${err?.message ?? err}`));
    // If the server never confirms, give up waiting after a grace period.
    stopGrace = setTimeout(() => { if (!terminal) { terminal = { status: 'stopped' }; streamAbort.abort(); } }, 15_000);
    stopGrace.unref?.();
  };
  if (o.signal) {
    if (o.signal.aborted) onAbort();
    else o.signal.addEventListener('abort', onAbort, { once: true });
  }

  const postReply = async (opId: string, reply: OpReply) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await api.opReply(sessionId, opId, local!.binding.clientId, reply);
        return;
      } catch (err: any) {
        // 404 = the server stopped waiting (timeout / run stopped): nothing to retry.
        if (err instanceof ApiError && err.status >= 400 && err.status < 500) return;
        await sleep(300 * (attempt + 1));
      }
    }
  };

  const handleOp = (ev: RunEvent) => {
    const op = ev.data as OpRequest;
    // Never execute without an explicit --local opt-in, for another client, or twice.
    if (!local || !op || typeof op.opId !== 'string') return;
    if (op.clientId !== local.binding.clientId) return;
    if (handledOps.has(op.opId) || stopRequested) return;
    handledOps.add(op.opId);
    const p = (async () => {
      const reply = await local.executor.handle(op);
      opsExecuted++;
      if (!reply.ok && render.verbose) render.info(`    · local ${op.method} refused: ${reply.error}`);
      if (reply.ok === false && reply.code === 'policy_denied') render.warn(`blocked by your local policy: ${reply.error}`);
      await postReply(op.opId, reply);
    })().catch((err) => render.warn(`local op failed: ${err?.message ?? err}`));
    inFlight.add(p);
    void p.finally(() => inFlight.delete(p));
  };

  const handleApproval = (ev: RunEvent) => {
    const d = ev.data ?? {};
    if (typeof d.approvalId !== 'string' || handledApprovals.has(d.approvalId) || stopRequested) return;
    handledApprovals.add(d.approvalId);
    const p = (async () => {
      const decision = await approver.decide({ approvalId: d.approvalId, tool: String(d.tool ?? 'tool'), args: d.args, note: d.note });
      if (stopRequested) return;
      await api.approve(d.approvalId, decision).catch((err) => render.warn(`could not send the decision: ${err?.message ?? err}`));
    })();
    inFlight.add(p);
    void p.finally(() => inFlight.delete(p));
  };

  const handleQuestion = (ev: RunEvent) => {
    const d = ev.data ?? {};
    if (typeof d.questionId !== 'string' || handledQuestions.has(d.questionId) || stopRequested) return;
    handledQuestions.add(d.questionId);
    const p = (async () => {
      const answer = await approver.answer({ questionId: d.questionId, question: String(d.question ?? ''), options: d.options });
      if (stopRequested) return;
      if (answer !== null) await api.answer(d.questionId, answer).catch((err) => render.warn(`could not send the answer: ${err?.message ?? err}`));
    })();
    inFlight.add(p);
    void p.finally(() => inFlight.delete(p));
  };

  const maxReconnects = o.maxReconnects ?? 5;
  const delay = o.reconnectDelayMs ?? 1_000;
  let failures = 0;
  while (!terminal) {
    try {
      for await (const ev of api.stream(sessionId, {
        local: !!local, clientId: local?.binding.clientId, lastEventId, signal: streamAbort.signal,
        onId: (id) => { lastEventId = id; },
      })) {
        failures = 0;
        switch (ev.type) {
          case 'workspace_op': handleOp(ev); break;
          case 'permission_request': handleApproval(ev); break;
          case 'ask_user': handleQuestion(ev); break;
          case 'complete':
            terminal = d(ev).interrupted || stopRequested ? { status: 'stopped' } : { status: 'complete' };
            break;
          case 'error': terminal = { status: 'error', message: String(d(ev).message ?? 'the run failed') }; break;
          case 'run_ended': {
            const st = d(ev).status;
            terminal = st === 'completed' ? { status: 'complete' } : st === 'cancelled' ? { status: 'stopped' } : { status: 'error', message: `run ${st}` };
            break;
          }
          case 'stopped': if (d(ev).reason === 'client_disconnected') terminal = { status: 'disconnected', message: 'the local client disconnected' }; break;
          default: break;
        }
        render.event(ev);
        if (terminal) break;
      }
      if (terminal || streamAbort.signal.aborted) break;
      // The server closed the stream without a terminal event (deploy, proxy): resume.
      failures++;
    } catch (err: any) {
      if (streamAbort.signal.aborted) break;
      if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
        terminal = { status: 'error', message: err.message };
        break;
      }
      failures++;
    }
    if (failures > maxReconnects) {
      local?.executor.killAll();
      terminal = { status: 'disconnected', message: 'lost the connection to the server' };
      break;
    }
    if (render.verbose) render.info(`  · reconnecting (${failures}/${maxReconnects})…`);
    await sleep(delay * failures);
  }

  // Let replies to the last ops / decisions go out before returning.
  if (inFlight.size) {
    let grace: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.allSettled([...inFlight]), new Promise<void>((r) => { grace = setTimeout(r, 5_000); })]);
    if (grace) clearTimeout(grace);
  }
  if (stopGrace) clearTimeout(stopGrace);
  if (terminal && (terminal as { status: TurnStatus }).status !== 'complete') local?.executor.killAll();
  o.signal?.removeEventListener('abort', onAbort);
  const t = terminal ?? { status: 'stopped' as TurnStatus };
  return { ok: t.status === 'complete', status: t.status, ...(t.message ? { message: t.message } : {}), opsExecuted };
}

function d(ev: RunEvent): any {
  return ev.data ?? {};
}
