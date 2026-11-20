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
import { useT } from '@/lib/i18n/client';
import { enCA } from '@/lib/i18n/catalogs/en-CA';
import type { MessageKey } from '@/lib/i18n/translate';

/** SEC-8: `label` is the nav-catalog key; the menu renders the active locale's text. */
export const CHAT_EXPORT_OPTIONS: ReadonlyArray<{ format: ChatExportFormat; label: MessageKey<'nav'> }> = [
  { format: 'md', label: 'exportMarkdown' },
  { format: 'json', label: 'exportJson' },
];

/** Download one chat's export; a failure becomes a toast with the server's reason. */
export async function exportChatWithToast(
  chatId: string,
  format: ChatExportFormat,
  download: (chatId: string, format: ChatExportFormat) => Promise<void> = downloadChatExport,
  notifyError: (message: string) => void = (m) => { toast.error(m); },
  fallbackMessage: string = enCA.nav.exportFailed,
): Promise<boolean> {
  try {
    await download(chatId, format);
    return true;
  } catch (e) {
    notifyError(e instanceof Error && e.message ? e.message : fallbackMessage);
    return false;
  }
}

export function ChatExportMenuItems({ chatId }: { chatId: string }) {
  const t = useT('nav');
  return (
    <>
      {CHAT_EXPORT_OPTIONS.map((o) => (
        <DropdownMenuItem key={o.format} onClick={() => void exportChatWithToast(chatId, o.format, undefined, undefined, t('exportFailed'))}>
          {o.format === 'json' ? <FileJson className="size-3.5 mr-2" /> : <FileDown className="size-3.5 mr-2" />}
          {t(o.label)}
        </DropdownMenuItem>
      ))}
    </>
  );
}
