'use client';
/**
 * FilesPane — the ONE "Files" section body (plain chats + coding sessions).
 *
 * History: 2026-09-23 folded the separate Artifacts tab into Files as a second
 * list under the uploads; 2026-10-07 (owner: "not artifacts it should just all
 * be files") removed that second list — the chat's documents (canvases) are
 * rows in the ONE files list (ChatFilesSection `docs`). This pane now only
 * swaps between that list and the document editor: while a document is OPEN
 * the list hides (display:none keeps its state) and the editor gets the full
 * panel height. A chatless session (no chat-keyed list) shows the document
 * panel alone — its own list is titled "Files". Pure layout: both parts
 * arrive as nodes.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { FileText } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useNarrowViewport } from '@/lib/use-narrow-viewport';
import {
  canvasDocLayout,
  CLOSED_CANVAS_SHEET,
  nextCanvasSheetState,
  type CanvasSheetState,
} from '@/lib/canvas-sheet';
import { CanvasSheet } from './CanvasSheet';

export interface FilesPaneProps {
  /** The files list (uploads + generated files + documents) — omitted for chatless sessions. */
  filesNode?: ReactNode;
  /** The document editor (or, chatless, the document list + editor). */
  docNode: ReactNode;
  /** True while a document is open in the editor. */
  docOpen?: boolean;
  /** Identity of the open document: opening a different document re-opens the mobile sheet. */
  docKey?: string | null;
}

export function FilesPane({ filesNode, docNode, docOpen = false, docKey }: FilesPaneProps) {
  const narrow = useNarrowViewport();
  const [sheet, setSheet] = useState<CanvasSheetState>(CLOSED_CANVAS_SHEET);

  useEffect(() => {
    setSheet(s => nextCanvasSheetState(s, docOpen ? 'doc-open' : 'doc-close'));
  }, [docKey, docOpen]);

  if (!filesNode) {
    return <div className="flex flex-col h-full min-h-0" data-testid="files-pane">{docNode}</div>;
  }

  const docInSheet = canvasDocLayout(narrow, docOpen) === 'sheet';

  return (
    <div className="flex flex-col h-full min-h-0" data-testid="files-pane">
      <div className={cn('flex-1 min-h-0', docOpen && !docInSheet && 'hidden')} data-testid="files-part">
        {filesNode}
      </div>
      {docOpen && !docInSheet ? <div className="flex-1 min-h-0" data-testid="doc-part">{docNode}</div> : null}
      {docInSheet && (
        <CanvasSheet
          open={sheet.open}
          onDismiss={() => setSheet(s => nextCanvasSheetState(s, 'dismiss'))}
        >
          {docNode}
        </CanvasSheet>
      )}
      {docInSheet && !sheet.open && (
        <button
          type="button"
          onClick={() => setSheet(s => nextCanvasSheetState(s, 'open'))}
          className="fixed bottom-3 left-3 z-(--z-overlay) md:hidden flex items-center gap-1.5 rounded-full border border-border bg-background/95 px-3 py-1.5 text-xs text-ink-2 shadow-md backdrop-blur animate-in fade-in"
          aria-label="Open canvas"
          data-testid="canvas-sheet-reopen"
        >
          <FileText className="size-3.5 text-ink-3" aria-hidden />
          Open canvas
        </button>
      )}
    </div>
  );
}

export default FilesPane;
