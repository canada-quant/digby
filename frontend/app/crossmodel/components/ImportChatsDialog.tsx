'use client';

/**
 * Import chats (CHAT-5): a Digby chat export (.json), or the conversations.json
 * from a ChatGPT or Claude data export, becomes new chats in the caller's
 * sidebar. Opened from the account menu. The pure ImportChatsBody renders every
 * state (idle / importing / done / error) so it is testable without a DOM.
 */

import { useRef, useState } from 'react';
import { FileUp, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  CHAT_IMPORT_MAX_BYTES,
  describeImportResult,
  importChatsFile,
  type ChatImportResult,
} from '@/lib/api/chat-transfer';

export type ImportChatsState =
  | { status: 'idle' }
  | { status: 'importing'; fileName: string }
  | { status: 'done'; fileName: string; result: ChatImportResult }
  | { status: 'error'; fileName: string; error: string };

const SOURCE_LABEL: Record<ChatImportResult['format'], string> = {
  digby: 'a Digby export',
  chatgpt: 'a ChatGPT export',
  claude: 'a Claude export',
};

/** Chats listed in the result; the rest are in the sidebar. */
export const RESULT_LIST_CAP = 50;

export function ImportChatsBody({ state, onChooseFile, onOpenChat }: {
  state: ImportChatsState;
  onChooseFile: () => void;
  onOpenChat: (chatId: string) => void;
}) {
  const importing = state.status === 'importing';
  return (
    <div className="space-y-3 text-sm">
      <p className="text-xs text-muted-foreground">
        Choose a Digby chat export (.json), or the <code>conversations.json</code> file from a ChatGPT or Claude
        data export (unzip the export first). Each conversation becomes a new chat. Attachments, images and tool
        output are not imported; a short note marks where they were.
      </p>
      <p className="text-[11px] text-muted-foreground">
        Up to 500 conversations and {CHAT_IMPORT_MAX_BYTES / (1024 * 1024)} MB per file.
      </p>
      <Button
        type="button"
        onClick={onChooseFile}
        disabled={importing}
        className="w-full gap-2 bg-send text-send-ink hover:opacity-90"
      >
        {importing ? (
          <>
            <Loader2 className="size-4 animate-spin" />
            Importing {state.fileName}…
          </>
        ) : (
          <>
            <FileUp className="size-4" />
            Choose file…
          </>
        )}
      </Button>

      {state.status === 'error' && (
        <p role="alert" className="text-xs text-destructive">
          {state.fileName}: {state.error}
        </p>
      )}

      {state.status === 'done' && (
        <div role="status" className="space-y-2">
          <p className="text-xs">
            {describeImportResult(state.result)} From {SOURCE_LABEL[state.result.format] ?? 'the file'}.
          </p>
          <ul className="max-h-56 space-y-1 overflow-y-auto">
            {state.result.chats.slice(0, RESULT_LIST_CAP).map((c) => (
              <li key={c.id} className="flex items-baseline gap-2">
                <button
                  type="button"
                  onClick={() => onOpenChat(c.id)}
                  className="min-w-0 truncate text-left text-ink hover:underline"
                >
                  {c.title}
                </button>
                <span className="flex-shrink-0 text-[11px] text-muted-foreground">
                  {c.messageCount} message{c.messageCount === 1 ? '' : 's'}
                  {c.truncatedMessages > 0 ? ` · ${c.truncatedMessages} later not imported` : ''}
                </span>
              </li>
            ))}
          </ul>
          {state.result.chats.length > RESULT_LIST_CAP && (
            <p className="text-[11px] text-muted-foreground">
              …and {state.result.chats.length - RESULT_LIST_CAP} more in your sidebar.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

export default function ImportChatsDialog({ onClose, onImported, onOpenChat }: {
  onClose: () => void;
  /** Called once the server has created the chats (refresh the sidebar). */
  onImported: (result: ChatImportResult) => void;
  onOpenChat: (chatId: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<ImportChatsState>({ status: 'idle' });

  const importFile = async (file: File | undefined) => {
    if (!file) return;
    setState({ status: 'importing', fileName: file.name });
    try {
      const result = await importChatsFile(file);
      setState({ status: 'done', fileName: file.name, result });
      onImported(result);
    } catch (e) {
      setState({ status: 'error', fileName: file.name, error: e instanceof Error && e.message ? e.message : 'Import failed.' });
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && state.status !== 'importing') onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm font-semibold">
            <FileUp className="size-4 text-ink-3" /> Import chats
          </DialogTitle>
          <DialogDescription className="sr-only">
            Import chats from a Digby, ChatGPT or Claude export file.
          </DialogDescription>
        </DialogHeader>
        <input
          ref={inputRef}
          type="file"
          accept=".json,application/json"
          className="hidden"
          data-testid="import-chats-input"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = ''; // the same file can be picked again after an error
            void importFile(file);
          }}
        />
        <ImportChatsBody state={state} onChooseFile={() => inputRef.current?.click()} onOpenChat={onOpenChat} />
      </DialogContent>
    </Dialog>
  );
}
