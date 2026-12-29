'use client';

/**
 * Remote MCP connector card (Account → Developer).
 *
 * Gives every user a one-click way to connect external MCP-capable bots and
 * clients (Grok Bot, Claude, Cursor, Windsurf, custom agents) to THIS Digby
 * instance over StreamableHTTP (`POST /mcp`) using their own scoped `dgt_…`
 * agent token — zero shared keys, zero vendor API keys.
 */

import { useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { copyTextToClipboard } from '@/lib/utils';
import { Check, Copy, KeyRound, Plug } from 'lucide-react';

function CopyBox({ label, value, multiline = false }: { label: string; value: string; multiline?: boolean }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (await copyTextToClipboard(value)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } else {
      toast.error('Copy failed — select the text manually');
    }
  };
  return (
    <div>
      <div className="text-[11px] text-muted-foreground mb-1">{label}</div>
      <div className="flex items-start gap-2">
        {multiline ? (
          <pre className="flex-1 overflow-x-auto rounded-md border border-border bg-muted/30 px-2.5 py-2 text-[11.5px] font-mono leading-relaxed select-all">
            {value}
          </pre>
        ) : (
          <code className="flex-1 rounded-md border border-border bg-muted/30 px-2.5 py-1.5 text-xs font-mono break-all select-all">
            {value}
          </code>
        )}
        <button
          type="button"
          onClick={copy}
          aria-label={`Copy: ${label}`}
          className="shrink-0 p-1.5 rounded-md border border-border text-muted-foreground hover:bg-muted"
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
        </button>
      </div>
    </div>
  );
}

export function RemoteMcpCard({ onCreateBotToken }: { onCreateBotToken: () => void }) {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://digby.ai';
  const endpoint = `${origin}/mcp`;
  const configSnippet = JSON.stringify(
    {
      mcpServers: {
        digby: {
          url: endpoint,
          headers: {
            Authorization: 'Bearer dgt_paste_your_agent_token_here',
          },
        },
      },
    },
    null,
    2,
  );

  return (
    <section className="rounded-xl border border-border p-3 space-y-3" data-testid="remote-mcp-card">
      <div className="flex items-center gap-2">
        <Plug className="size-4 text-brand-accent" />
        <h3 className="text-sm font-semibold">Connect external bots via Remote MCP</h3>
      </div>
      <p className="text-xs text-muted-foreground">
        Point any remote MCP client (Grok Bot, Claude, Cursor, or your own agent) at this instance&apos;s
        StreamableHTTP endpoint with a scoped <code className="font-mono">dgt_…</code> token. External bots can send
        messages, check run status, and read transcripts/receipts strictly within the scopes you grant. On self-hosted
        installs, start <code className="font-mono">digby-mcp</code> (<code className="font-mono">--profile mcp-platform</code>)
        and proxy <code className="font-mono">/mcp</code> through your TLS reverse proxy.
      </p>
      <CopyBox label="Remote MCP endpoint (StreamableHTTP)" value={endpoint} />
      <CopyBox label="MCP client config" value={configSnippet} multiline />
      <div className="flex items-center gap-3 flex-wrap">
        <button
          type="button"
          onClick={onCreateBotToken}
          className="flex items-center gap-1.5 text-xs bg-brand text-brand-foreground rounded-md px-3 py-1.5"
        >
          <KeyRound className="size-3.5" /> Create MCP bot token
        </button>
        <Link href="/help/digby-mcp" className="text-xs text-brand-accent hover:underline">
          MCP tools &amp; scope guide
        </Link>
      </div>
    </section>
  );
}
