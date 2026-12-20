'use client';

/**
 * Import & Export chats section inside Settings → General → Import & data
 * (relocated out of the sidebar account menu so the rail menu stays focused).
 * Reuses ImportChatsBody and importChatsFile from ImportChatsDialog.
 */

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Download, FileUp } from 'lucide-react';
import { toast } from 'sonner';
import { importChatsFile } from '@/lib/api/chat-transfer';
import { CHAT_DEEP_LINK } from '@/lib/session-links';
import { useT } from '@/lib/i18n/client';
import { ImportChatsBody, type ImportChatsState } from '../components/ImportChatsDialog';

export function ImportChatsSection() {
  const router = useRouter();
  const tNav = useT('nav');
  const t = useT('account');
  const inputRef = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<ImportChatsState>({ status: 'idle' });

  const importFile = async (file: File | undefined) => {
    if (!file) return;
    setState({ status: 'importing', fileName: file.name });
    try {
      const result = await importChatsFile(file);
      setState({ status: 'done', fileName: file.name, result });
      toast.success(tNav('importSummaryLine', {
        count: result.imported,
        skipped: result.skipped ? tNav('importSkippedPart', { count: result.skipped }) : '',
      }));
    } catch (e) {
      setState({
        status: 'error',
        fileName: file.name,
        error: e instanceof Error && e.message ? e.message : tNav('importFailed'),
      });
    }
  };

  return (
    <div className="space-y-6 max-w-2xl" data-testid="import-chats-section">
      <section className="rounded-xl border border-line bg-card p-6 space-y-4">
        <div className="flex items-start gap-3">
          <FileUp className="size-4 text-ink mt-0.5 shrink-0" aria-hidden />
          <div>
            <h2 className="text-sm font-semibold mb-0.5">{t('importChatsTitle')}</h2>
            <p className="text-xs text-muted-foreground leading-relaxed">{t('importChatsHint')}</p>
          </div>
        </div>
        <input
          ref={inputRef}
          type="file"
          accept=".json,application/json"
          className="hidden"
          data-testid="import-chats-input"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            void importFile(file);
          }}
        />
        <ImportChatsBody
          state={state}
          onChooseFile={() => inputRef.current?.click()}
          onOpenChat={(chatId) => router.push(`${CHAT_DEEP_LINK}${encodeURIComponent(chatId)}`)}
        />
      </section>

      <section className="rounded-xl border border-line bg-card p-6">
        <div className="flex items-start gap-3">
          <Download className="size-4 text-ink mt-0.5 shrink-0" aria-hidden />
          <div>
            <h2 className="text-sm font-semibold mb-0.5">{t('exportChatsTitle')}</h2>
            <p className="text-xs text-muted-foreground leading-relaxed">{t('exportChatsHint')}</p>
          </div>
        </div>
      </section>
    </div>
  );
}
