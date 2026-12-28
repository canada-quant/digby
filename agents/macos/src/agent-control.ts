/**
 * Agent CONTROL SOCKET (ticket c3c85c5b) — the daemon-side Unix socket the
 * CLI asks permission/consent questions over.
 *
 * WHY THIS EXISTS — TCC ATTRIBUTES THE PROBE TO THE RESPONSIBLE PROCESS.
 * macOS TCC does not evaluate "can this FILE read chat.db?" per binary in
 * isolation: it attributes every access check to the *responsible process*
 * — for a command typed in Terminal, the launching shell's Terminal.app,
 * NOT the launchd-run DigbyAgent daemon that actually holds the Full Disk
 * Access grant. So `digby-agent fda-check` (or `status`) typed in a
 * terminal printed FDA_MISSING on a Mac whose daemon was fully granted,
 * and no agent-side probe could ever fix that: the CLI process is a
 * different TCC subject from the daemon by construction. The only place
 * the verdict can be *evaluated* truthfully is inside the daemon process
 * itself. This module is the channel: the daemon listens on
 * ~/Library/Application Support/Digby/agent-control.sock (chmod 0600) and
 * answers a fixed vocabulary of read-only ops — {op:'doctor' | 'calendar_consent_status'
 * | 'chatdb'} — one newline-terminated JSON request per connection, one
 * newline-terminated JSON response back.
 *
 * Protocol (deliberately tiny, mirroring the calendar-bridge.ts client
 * pattern): request `{"op":"doctor"}\n`, response
 * `{"ok":true,"op":"doctor","result":…}\n` or `{"ok":false,"op":"doctor",
 * "error":"…"}\n`. The socket is 0600 — same-user only — and every op here
 * is a READ; nothing can be commanded through it.
 *
 * Never throws: a CLI that cannot reach the daemon must degrade to its own
 * (clearly-labelled) shell context, never crash — see doctor.ts.
 */

import { chmodSync, existsSync, unlinkSync } from 'fs';
import { createConnection, createServer, Server, Socket } from 'net';
import { homedir } from 'os';
import { join } from 'path';

/** The ops the daemon answers. All read-only. The result is JSON-serialized
 *  as the response envelope's `result` — the shapes belong to doctor.ts /
 *  chatdb.ts, not to the transport. */
export interface AgentControlOps {
  doctor(): unknown | Promise<unknown>;
  calendarConsentStatus(): unknown | Promise<unknown>;
  /** The daemon's OWN chat.db verdict. `pid`/`version` ride along (additive,
   *  c3c85c5b) so the CLI's fda-check/status can name the authority it
   *  quoted — "daemon pid N — authoritative" is only honest with a real N. */
  chatdb(): { ok: boolean; error?: string; pid?: number; version?: string } | Promise<{ ok: boolean; error?: string; pid?: number; version?: string }>;
}

/** A live control server handle (for runLoop's log line and tests). */
export interface AgentControlServer {
  path: string;
  /** Stop listening and remove the socket file (tests; the daemon relies on
   *  the process-exit cleanup instead). */
  close(): Promise<void>;
}

/** The socket path. `DIGBY_AGENT_CONTROL_SOCK_PATH` overrides — the test
 *  seam, same precedent as `DIGBY_CALENDAR_SOCK_PATH` in calendar-bridge.ts
 *  (never set by the installer or the plist). */
export function agentControlSocketPath(): string {
  const override = process.env.DIGBY_AGENT_CONTROL_SOCK_PATH;
  if (override && override.trim()) return override.trim();
  return join(homedir(), 'Library', 'Application Support', 'Digby', 'agent-control.sock');
}

/** Ops the server will dispatch (fixed vocabulary — unknown ops are refused
 *  in the response envelope, never routed to a caller-supplied key). */
function dispatchTable(ops: AgentControlOps): Record<string, () => unknown | Promise<unknown>> {
  return {
    doctor: () => ops.doctor(),
    calendar_consent_status: () => ops.calendarConsentStatus(),
    chatdb: () => ops.chatdb(),
  };
}

/**
 * Start the control server. Resolves with the server handle, or null when
 * the socket could not be owned:
 *   - ANOTHER daemon already owns a LIVE socket → log + null. The live
 *     socket is NEVER unlinked — stealing the path out from under a running
 *     daemon would silently cut its CLI surface (the c6e91d19 multi-poller
 *     lesson: two agents on one token is the failure mode, not a feature).
 *     (Enforced by the `owned` flag: a server that never listened may not
 *     unlink — review round 2 M1 caught the yield path doing exactly that.)
 *   - a crash-leftover socket file (nothing answers) → unlink + ONE retry.
 *   - anything else → log + null. Never throws: the daemon's poll loop must
 *     not die because a diagnostics socket could not bind.
 */
export function startAgentControlServer(
  ops: AgentControlOps,
  opts: { log?: (msg: string) => void } = {},
): Promise<AgentControlServer | null> {
  const sockPath = agentControlSocketPath();
  const log = opts.log ?? (() => { /* quiet by default */ });
  const table = dispatchTable(ops);

  let server: Server | null = null;
  let exitCleanup: (() => void) | null = null;
  let closed = false;
  // Review round 2 (M1): only a server that actually LISTENED on sockPath
  // may ever unlink it. The yield path (live socket owned by another daemon)
  // runs finish(null) → server.close() on a NEVER-listened server, and Node
  // still emits 'close' — without this flag that handler ran cleanupSync()
  // and unlinked the LIVE daemon's socket ~10 ms after "yielding", silently
  // killing its CLI surface (fda-check → FDA_UNVERIFIED) until restart.
  let owned = false;

  const cleanupSync = (): void => {
    if (exitCleanup) {
      try { process.removeListener('exit', exitCleanup); } catch { /* best-effort */ }
      exitCleanup = null;
    }
    try {
      if (existsSync(sockPath)) unlinkSync(sockPath);
    } catch { /* best-effort — a leftover file is re-handled on next bind */ }
  };

  const handleConnection = (sock: Socket): void => {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('error', () => { /* a dropped CLI is not the daemon's problem */ });
    sock.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) return; // keep buffering until the request line is whole
      const line = buf.slice(0, nl).trim();
      let op = '';
      try {
        const parsed = JSON.parse(line);
        op = typeof parsed?.op === 'string' ? parsed.op : '';
      } catch { op = ''; }
      buf = ''; // one op per connection — anything after the first line is ignored
      void (async () => {
        let payload: string;
        try {
          // Review round 2 (m1): OWN keys only — a bare table[op] lookup
          // routes 'constructor'/'toString'/… to Object.prototype members
          // (inherited and read-only, but "unknown op refused" must be
          // literally true, not true-for-non-prototype-keys).
          const fn = Object.prototype.hasOwnProperty.call(table, op)
            ? table[op]
            : undefined;
          if (!fn) {
            payload = JSON.stringify({ ok: false, op, error: `unknown op: ${op || '(none)'}` });
          } else {
            const result = await fn();
            payload = JSON.stringify({ ok: true, op, result });
          }
        } catch (e: unknown) {
          const error = (e instanceof Error && e.message) ? e.message : String(e);
          payload = JSON.stringify({ ok: false, op, error });
        }
        try {
          sock.write(payload + '\n');
          sock.end();
        } catch { /* the CLI may already have timed out and hung up */ }
      })();
    });
  };

  /** Is anything listening on sockPath right now? (connect-probe, 750ms bound) */
  const isLive = (): Promise<boolean> =>
    new Promise((resolve) => {
      const probe = createConnection(sockPath);
      const done = (v: boolean) => {
        clearTimeout(timer);
        try { probe.destroy(); } catch { /* best-effort */ }
        resolve(v);
      };
      const timer = setTimeout(() => done(false), 750);
      probe.on('connect', () => {
        // Something answered — do not talk to it, just learn it is alive.
        // (A real op round-trip happens on the CLI side via askAgentControl.)
        done(true);
      });
      probe.on('error', () => done(false));
    });

  return new Promise((resolve) => {
    const finish = (handle: AgentControlServer | null): void => {
      if (!handle && server) {
        try { server.close(); } catch { /* best-effort */ }
        server = null;
      }
      resolve(handle);
    };

    const listen = (retriedStaleFile: boolean): void => {
      server = createServer(handleConnection);
      server.on('error', (err: NodeJS.ErrnoException) => {
        if (err && (err.code === 'EADDRINUSE' || err.code === 'EEXIST') && existsSync(sockPath)) {
          // The file exists. Live socket → yield; dead leftover → reclaim once.
          void isLive().then((live) => {
            if (live) {
              log(`ℹ️  agent control socket ${sockPath} is owned by another running daemon — not taking it (c3c85c5b)`);
              finish(null);
              return;
            }
            if (retriedStaleFile) {
              log(`⚠️  agent control socket ${sockPath} is stale and could not be reclaimed — CLI verdicts will read their own context (c3c85c5b)`);
              finish(null);
              return;
            }
            try { unlinkSync(sockPath); } catch { /* fall through to the retry */ }
            listen(true);
          });
          return;
        }
        log(`⚠️  agent control socket ${sockPath} could not listen (${err?.message || err}) — CLI verdicts will read their own context (c3c85c5b)`);
        finish(null);
      });
      server.listen(sockPath, () => {
        owned = true; // review round 2 (M1): the bind succeeded — the socket file is OURS from here on
        try { chmodSync(sockPath, 0o600); } catch { /* best-effort — the dir is user-only */ }
        exitCleanup = cleanupSync;
        try { process.on('exit', cleanupSync); } catch { /* best-effort */ }
        finish({
          path: sockPath,
          close: () =>
            new Promise<void>((resolveClose) => {
              closed = true;
              // 0562fdf3: settle() must run AT MOST ONCE. The 500 ms fallback
              // below was never cleared, so after the normal server.close()
              // settle it fired cleanupSync() a SECOND time 500 ms later —
              // unconditionally unlinking sockPath, which by then a NEW
              // server (the next test / a restarted daemon) had re-bound on
              // the same path: its live socket vanished under it and every
              // CLI after that hit ENOENT. Idempotence + clearTimeout make
              // the fallback a true one-shot either way it settles.
              let settled = false;
              let fallback: ReturnType<typeof setTimeout> | undefined;
              const settle = () => {
                if (settled) return;
                settled = true;
                if (fallback) clearTimeout(fallback);
                cleanupSync();
                resolveClose();
              };
              if (!server) return settle();
              try { server.close(() => settle()); } catch { settle(); }
              // A server with an open connection may never emit 'close' on
              // its own; do not let that hang the caller.
              fallback = setTimeout(settle, 500);
              fallback.unref?.();
            }),
        });
      });
      // A listen-time crash after a successful bind (extremely unlikely):
      server.on('close', () => {
        // Review round 2 (M1): `closed` alone is not enough — the yield path
        // closes a NEVER-listened server and 'close' still fires. Only a
        // server that owned the listen may unlink the path.
        if (!closed && owned) cleanupSync();
      });
    };

    listen(false);
  });
}

/**
 * Ask the daemon one op. Returns the parsed response object
 * ({ok, op, result|error}), or null on ANY failure — never throws, never
 * hangs. Up to 3 attempts spaced ~300 ms: install.sh probes fda-check right
 * after `launchctl load`, and the daemon writes its running-agent stamp
 * just BEFORE this server listens (c3c85c5b) — the race window is exactly
 * one retry wide.
 */
export function askAgentControl(op: string, timeoutMs = 2500): Promise<Record<string, unknown> | null> {
  const sockPath = agentControlSocketPath();

  const oneAttempt = (): Promise<Record<string, unknown> | null> =>
    new Promise((resolve) => {
      let settled = false;
      let buf = '';
      const finish = (val: Record<string, unknown> | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { sock.destroy(); } catch { /* best-effort */ }
        resolve(val);
      };
      const sock = createConnection(sockPath);
      const timer = setTimeout(() => finish(null), timeoutMs);
      sock.on('connect', () => {
        try {
          sock.write(JSON.stringify({ op }) + '\n');
        } catch {
          finish(null);
        }
      });
      sock.on('data', (chunk: string | Buffer) => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl === -1) return;
        const line = buf.slice(0, nl).trim();
        try {
          const parsed = JSON.parse(line);
          finish(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null);
        } catch {
          finish(null);
        }
      });
      sock.on('end', () => {
        if (settled) return;
        const line = buf.trim();
        if (!line) return finish(null);
        try {
          const parsed = JSON.parse(line);
          finish(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null);
        } catch {
          finish(null);
        }
      });
      sock.on('error', () => finish(null));
    });

  return (async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 300));
      const res = await oneAttempt();
      if (res !== null) return res;
    }
    return null;
  })();
}
