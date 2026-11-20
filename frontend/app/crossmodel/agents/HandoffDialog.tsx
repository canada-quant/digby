'use client';

/**
 * Hand an agent a task (SUP-2). The task is posted into the agent's home
 * conversation as your own message and runs there in the background — you can
 * close this and come back. A busy agent queues it behind the run in progress.
 */

import { useEffect, useId, useRef, useState } from 'react';
import { Loader2, Send } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { namedAgentErrorMessage, namedAgentsApi, type HandoffResult } from '@/lib/api/named-agents';
import { NAMED_AGENT_LIMITS } from '@/lib/named-agents';
import { BTN_GHOST, BTN_PRIMARY, INPUT } from './AgentBits';

export interface HandoffTarget {
  id: string;
  name: string;
}

export function HandoffDialog({ agent, open, onOpenChange, onHandedOff }: {
  agent: HandoffTarget | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onHandedOff: (agent: HandoffTarget, result: HandoffResult) => void;
}) {
  const ids = useId();
  const [task, setTask] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (open) { setTask(''); setError(null); setSending(false); }
  }, [open, agent?.id]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!agent) return;
    const text = task.trim();
    if (!text) { setError('Describe the task'); ref.current?.focus(); return; }
    if (text.length > NAMED_AGENT_LIMITS.handoffMax) { setError(`A task must be at most ${NAMED_AGENT_LIMITS.handoffMax.toLocaleString('en-US')} characters`); return; }
    setSending(true);
    setError(null);
    try {
      const result = await namedAgentsApi.handoff(agent.id, text);
      onHandedOff(agent, result);
      onOpenChange(false);
    } catch (err) {
      setError(namedAgentErrorMessage(err, 'Could not hand off the task. Try again.'));
    } finally {
      setSending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Hand off to {agent?.name}</DialogTitle>
          <DialogDescription>
            It works on this in its own conversation, with its responsibilities, tools, memory and approval rules. You can close this and check back in Activity.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="space-y-3" data-handoff-form>
          <label htmlFor={`${ids}-task`} className="sr-only">Task</label>
          <textarea
            ref={ref}
            id={`${ids}-task`}
            value={task}
            rows={5}
            autoFocus
            maxLength={NAMED_AGENT_LIMITS.handoffMax}
            placeholder="e.g. Go through yesterday's invoices and draft a summary for Dana."
            onChange={(e) => setTask(e.target.value)}
            aria-invalid={!!error}
            aria-describedby={error ? `${ids}-error` : undefined}
            className={cn(INPUT, 'resize-y leading-relaxed')}
          />
          {error && <p id={`${ids}-error`} role="alert" className="text-[12px] text-destructive">{error}</p>}
          <div className="flex items-center justify-end gap-2">
            <button type="button" onClick={() => onOpenChange(false)} disabled={sending} className={BTN_GHOST}>Cancel</button>
            <button type="submit" disabled={sending} className={BTN_PRIMARY}>
              {sending ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Send className="size-3.5" aria-hidden="true" />}
              Hand off
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
