'use client';

/**
 * ENG-12 — "Use Digby Code from your terminal" (Account → Developer).
 *
 * The install + login commands for the `digby` CLI, a shortcut that prefills
 * the agent-token form with the scope the CLI needs (code:run), and the
 * account's recent LOCAL-CHECKOUT sessions with their "client" badge. The
 * sessions list reads the CLI's own API (/digby/platform/code/sessions),
 * which also accepts the account session; it stays hidden when empty or on error.
 */

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { codeCliApi, type CliSessionSummary } from '@/lib/api/platform';
import { relativeTime } from '@/lib/relative-time';
import { Check, Copy, KeyRound, Terminal } from 'lucide-react';

function CommandLine({ label, command }: { label: string; command: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error('Copy failed — select the command manually');
    }
  };
  return (
    <div>
      <div className="text-[11px] text-muted-foreground mb-1">{label}</div>
      <div className="flex items-center gap-2">
        <code className="flex-1 rounded-md border border-border bg-muted/30 px-2.5 py-1.5 text-xs font-mono break-all select-all">{command}</code>
        <button
          type="button"
          onClick={copy}
          aria-label={`Copy: ${command}`}
          className="shrink-0 p-1.5 rounded-md border border-border text-muted-foreground hover:bg-muted"
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
        </button>
      </div>
    </div>
  );
}

export function DigbyCliCard({ onCreateToken }: { onCreateToken: () => void }) {
  const [sessions, setSessions] = useState<CliSessionSummary[]>([]);
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://your-digby-instance';

  useEffect(() => {
    let alive = true;
    codeCliApi.listSessions({ local: true, limit: 5 })
      .then((s) => { if (alive) setSessions(Array.isArray(s) ? s : []); })
      .catch(() => { /* optional panel — never an error state */ });
    return () => { alive = false; };
  }, []);

  return (
    <section className="rounded-xl border border-border p-3 space-y-3" data-testid="digby-cli-card">
      <div className="flex items-center gap-2">
        <Terminal className="size-4 text-brand-accent" />
        <h3 className="text-sm font-semibold">Use Digby Code from your terminal</h3>
      </div>
      <p className="text-xs text-muted-foreground">
        The <code className="font-mono">digby</code> CLI streams coding sessions to your terminal and asks before edits and
        commands, inline. With <code className="font-mono">--local</code> it works on a checkout on your own machine: Digby&apos;s
        tools run there, as you, while the agent stays on this server.
      </p>
      <CommandLine label="Quick install from this instance (Node 20+)" command={`curl -fsSL ${origin}/api/digby/coding/cli/install.sh | sh`} />
      <CommandLine label="Install (Node 20+)" command="npm install -g @digby/cli" />
      <CommandLine label="Log in (paste the token when asked)" command={`digby login --url ${origin}`} />
      <CommandLine label="Work on the checkout you are in" command="digby code --local" />
      <div className="flex items-center gap-3 flex-wrap">
        <button
          type="button"
          onClick={onCreateToken}
          className="flex items-center gap-1.5 text-xs bg-brand text-brand-foreground rounded-md px-3 py-1.5"
        >
          <KeyRound className="size-3.5" /> Create a CLI token
        </button>
        <Link href="/help/digby-code-cli" className="text-xs text-brand-accent hover:underline">
          How local mode stays safe
        </Link>
      </div>
      {sessions.length > 0 && (
        <div className="space-y-1.5">
          <h4 className="text-xs font-medium text-muted-foreground">Recent terminal sessions</h4>
          {sessions.map((s) => (
            <div key={s.id} className="flex items-center gap-2 rounded-lg border border-border px-2.5 py-1.5">
              <span className="text-xs font-medium truncate">{s.title}</span>
              {s.clientWorkspace && (
                <Badge variant="info" className="text-[10px] font-mono" title="Runs on a local checkout through the Digby CLI">client</Badge>
              )}
              <span className="flex-1 min-w-0 truncate text-[11px] font-mono text-muted-foreground">{s.clientWorkspace?.root}</span>
              <span className="shrink-0 text-[11px] text-muted-foreground">{relativeTime(s.updatedAt)}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
