'use client';

/**
 * Chat export items for the sidebar row's ⋮ menu (CHAT-5). Per-chat actions
 * live on that menu (FloatingChrome's header deliberately carries none), so
 * Export sits beside Rename / Share / Archive / Delete. Owner-only server-side;
 * the host renders these only where it renders the other owner-only items.
 */

import { FileDown, FileJson } from 'lucide-react';
import { toast } from 'sonner';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { downloadChatExport, type ChatExportFormat } from '@/lib/api/chat-transfer';

export const CHAT_EXPORT_OPTIONS: ReadonlyArray<{ format: ChatExportFormat; label: string }> = [
  { format: 'md', label: 'Export Markdown' },
  { format: 'json', label: 'Export JSON' },
];

/** Download one chat's export; a failure becomes a toast with the server's reason. */
export async function exportChatWithToast(
  chatId: string,
  format: ChatExportFormat,
  download: (chatId: string, format: ChatExportFormat) => Promise<void> = downloadChatExport,
  notifyError: (message: string) => void = (m) => { toast.error(m); },
): Promise<boolean> {
  try {
    await download(chatId, format);
    return true;
  } catch (e) {
    notifyError(e instanceof Error && e.message ? e.message : 'Export failed.');
    return false;
  }
}

export function ChatExportMenuItems({ chatId }: { chatId: string }) {
  return (
    <>
      {CHAT_EXPORT_OPTIONS.map((o) => (
        <DropdownMenuItem key={o.format} onClick={() => void exportChatWithToast(chatId, o.format)}>
          {o.format === 'json' ? <FileJson className="size-3.5 mr-2" /> : <FileDown className="size-3.5 mr-2" />}
          {o.label}
        </DropdownMenuItem>
      ))}
    </>
  );
}
