'use client';

/**
 * The Assistants page body (CHAT-11): My assistants, Shared with me and the
 * org Gallery, plus the builder, sharing and delete flows.
 *
 * - Cards show the avatar, name and description; "Start chat" opens a new chat
 *   with the assistant (its name and starters greet the user there).
 * - Only the owner or an admin sees Edit / Share / Delete (the server enforces
 *   it either way); every adult can Duplicate into their own list.
 * - A Digby Kids account sees only "Shared with me" (what its parent or an
 *   admin shared) and can only start chats.
 * - Every list has a loading skeleton, an honest error with Retry, and a real
 *   empty state.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Bot, Globe2, Loader2, Plus, Search, Users } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { LoadErrorState } from '@/components/ui/load-error-state';
import {
  assistantApiErrorMessage,
  assistantsApi,
  type Assistant,
  type AssistantBuilderMeta,
  type AssistantGalleryPage,
  type AssistantLists,
  type AssistantSummary,
  type AssistantVisibility,
} from '@/lib/api/assistants';
import { AssistantCard, AssistantCardSkeleton, BTN_GHOST, BTN_PRIMARY } from './AssistantCard';
import { AssistantBuilder } from './AssistantBuilder';
import { ShareAssistantDialog } from './ShareAssistantDialog';

export type AssistantsTab = 'mine' | 'shared' | 'gallery';

const GALLERY_PAGE = 24;
const GRID = 'grid gap-3 sm:grid-cols-2 xl:grid-cols-3';

function EmptyState({ icon: Icon, title, body, action }: { icon: React.ElementType; title: string; body: string; action?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-line px-6 py-14 text-center" data-assistants-empty>
      <span className="flex size-11 items-center justify-center rounded-full bg-brand-soft text-brand-text">
        <Icon className="size-5" aria-hidden="true" />
      </span>
      <p className="text-[14px] font-semibold text-ink">{title}</p>
      <p className="max-w-sm text-[12.5px] text-ink-3">{body}</p>
      {action}
    </div>
  );
}

function Skeletons({ n = 3 }: { n?: number }) {
  return (
    <ul className={GRID} aria-busy="true" aria-label="Loading assistants">
      {Array.from({ length: n }, (_, i) => <AssistantCardSkeleton key={i} />)}
    </ul>
  );
}

export interface AssistantsViewProps {
  tab: AssistantsTab;
  isKid: boolean;
  /** Open the chat a "Start chat" created (the host navigates). */
  onOpenChat: (chatId: string) => void;
  /** Tell the host the builder opened/closed (it hides the tab strip while editing). */
  onEditingChange?: (editing: boolean) => void;
}

type BuilderState = null | { mode: 'new' } | { mode: 'edit'; assistant: Assistant };

export function AssistantsView({ tab, isKid, onOpenChat, onEditingChange }: AssistantsViewProps) {
  const [lists, setLists] = useState<AssistantLists | null>(null);
  const [listsError, setListsError] = useState(false);
  const [listsLoading, setListsLoading] = useState(true);
  const [gallery, setGallery] = useState<AssistantGalleryPage | null>(null);
  const [galleryError, setGalleryError] = useState(false);
  const [galleryLoading, setGalleryLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [builder, setBuilder] = useState<BuilderState>(null);
  const [meta, setMeta] = useState<AssistantBuilderMeta | null>(null);
  const [metaError, setMetaError] = useState(false);
  const [busy, setBusy] = useState<{ id: string; action: 'start' | 'duplicate' | 'delete' } | null>(null);
  const [sharing, setSharing] = useState<AssistantSummary | null>(null);
  const [deleting, setDeleting] = useState<AssistantSummary | null>(null);
  const galleryReq = useRef(0);

  const loadLists = useCallback(async () => {
    setListsLoading(true);
    setListsError(false);
    try {
      setLists(await assistantsApi.list());
    } catch {
      setListsError(true);
    } finally {
      setListsLoading(false);
    }
  }, []);

  const loadGallery = useCallback(async (q: string, offset = 0) => {
    const req = ++galleryReq.current;
    setGalleryLoading(true);
    setGalleryError(false);
    try {
      const page = await assistantsApi.gallery({ q: q.trim() || undefined, offset, limit: GALLERY_PAGE });
      if (req !== galleryReq.current) return;
      setGallery((prev) => (offset > 0 && prev ? { ...page, items: [...prev.items, ...page.items] } : page));
    } catch {
      if (req === galleryReq.current) setGalleryError(true);
    } finally {
      if (req === galleryReq.current) setGalleryLoading(false);
    }
  }, []);

  useEffect(() => { void loadLists(); }, [loadLists]);

  // The gallery loads when its tab opens, and re-searches (debounced) as the query changes.
  useEffect(() => {
    if (tab !== 'gallery' || isKid) return;
    const t = setTimeout(() => { void loadGallery(query, 0); }, query ? 250 : 0);
    return () => clearTimeout(t);
  }, [tab, query, isKid, loadGallery]);

  // Switching tabs closes the builder.
  useEffect(() => { setBuilder(null); }, [tab]);
  useEffect(() => { onEditingChange?.(builder !== null); }, [builder, onEditingChange]);

  const openBuilder = async (next: Exclude<BuilderState, null>) => {
    setBuilder(next);
    if (!meta) {
      setMetaError(false);
      try { setMeta(await assistantsApi.meta()); } catch { setMetaError(true); }
    }
  };

  const edit = async (a: AssistantSummary) => {
    try {
      const full = await assistantsApi.get(a.id);
      await openBuilder({ mode: 'edit', assistant: full });
    } catch (err) {
      toast.error(assistantApiErrorMessage(err, 'Could not open the assistant.'));
    }
  };

  const start = async (a: AssistantSummary) => {
    setBusy({ id: a.id, action: 'start' });
    try {
      const { chat } = await assistantsApi.startChat(a.id);
      onOpenChat(chat.id);
    } catch (err) {
      toast.error(assistantApiErrorMessage(err, 'Could not start a chat with this assistant.'));
      setBusy(null);
    }
  };

  const duplicate = async (a: AssistantSummary) => {
    setBusy({ id: a.id, action: 'duplicate' });
    try {
      const copy = await assistantsApi.duplicate(a.id);
      setLists((l) => (l ? { ...l, mine: [copy, ...l.mine] } : l));
      toast.success(`Added "${copy.name}" to My assistants`);
    } catch (err) {
      toast.error(assistantApiErrorMessage(err, 'Could not duplicate the assistant.'));
    } finally {
      setBusy(null);
    }
  };

  const confirmDelete = async () => {
    const a = deleting;
    if (!a) return;
    setBusy({ id: a.id, action: 'delete' });
    try {
      await assistantsApi.remove(a.id);
      setLists((l) => (l ? { ...l, mine: l.mine.filter((x) => x.id !== a.id), shared: l.shared.filter((x) => x.id !== a.id) } : l));
      setGallery((g) => (g ? { ...g, items: g.items.filter((x) => x.id !== a.id), total: Math.max(0, g.total - 1) } : g));
      toast.message(`Deleted ${a.name}. Chats that used it continue as normal chats.`);
    } catch (err) {
      toast.error(assistantApiErrorMessage(err, 'Could not delete the assistant.'));
    } finally {
      setBusy(null);
      setDeleting(null);
    }
  };

  const onSaved = (saved: Assistant, created: boolean) => {
    setBuilder(null);
    setLists((l) => {
      if (!l) return l;
      const mine = created ? [saved, ...l.mine] : l.mine.map((x) => (x.id === saved.id ? saved : x));
      const shared = l.shared.map((x) => (x.id === saved.id ? saved : x));
      return { ...l, mine, shared };
    });
    setGallery((g) => (g ? { ...g, items: g.items.map((x) => (x.id === saved.id ? saved : x)) } : g));
    toast.success(created ? `Created ${saved.name}` : `Saved ${saved.name}`);
  };

  const setVisibility = (id: string, visibility: AssistantVisibility) => {
    setLists((l) => (l ? { ...l, mine: l.mine.map((x) => (x.id === id ? { ...x, visibility } : x)) } : l));
  };

  const card = (a: AssistantSummary) => (
    <AssistantCard
      key={a.id}
      assistant={a}
      canDuplicate={!isKid}
      busy={busy?.id === a.id ? busy.action : null}
      onStart={start}
      onEdit={isKid ? undefined : edit}
      onShare={isKid ? undefined : setSharing}
      onDuplicate={isKid ? undefined : duplicate}
      onDelete={isKid ? undefined : setDeleting}
    />
  );

  // ── The builder replaces the list while open ──
  if (builder) {
    if (metaError) {
      return <LoadErrorState message="Couldn't load the assistant builder." onRetry={() => { setMeta(null); void openBuilder(builder); }} />;
    }
    if (!meta) {
      return <div className="flex justify-center py-16 text-ink-3"><Loader2 className="size-5 animate-spin" aria-label="Loading the builder" /></div>;
    }
    return (
      <div>
        <h2 className="mb-4 text-[15px] font-semibold text-ink">{builder.mode === 'edit' ? `Edit ${builder.assistant.name}` : 'New assistant'}</h2>
        <AssistantBuilder
          meta={meta}
          initial={builder.mode === 'edit' ? builder.assistant : undefined}
          onSaved={onSaved}
          onCancel={() => setBuilder(null)}
        />
      </div>
    );
  }

  const mine = lists?.mine ?? [];
  const shared = lists?.shared ?? [];
  const limit = lists?.limit ?? 50;

  return (
    <div data-assistants-tab={tab}>
      {tab === 'mine' && !isKid && (
        <section aria-labelledby="assistants-mine-title">
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <h2 id="assistants-mine-title" className="sr-only">My assistants</h2>
            <p className="min-w-0 flex-1 text-[12.5px] text-ink-3">
              Bundle instructions, starters, knowledge and tools into an assistant you can chat with, share, or publish to your workspace.
            </p>
            {lists && <span className="text-[11.5px] tabular-nums text-ink-3">{mine.length} of {limit}</span>}
            <button type="button" onClick={() => void openBuilder({ mode: 'new' })} disabled={!!lists && mine.length >= limit} className={BTN_PRIMARY}>
              <Plus className="size-3.5" aria-hidden="true" /> New assistant
            </button>
          </div>
          {listsError && !lists ? (
            <LoadErrorState message="Couldn't load your assistants." onRetry={() => void loadLists()} retrying={listsLoading} />
          ) : listsLoading && !lists ? (
            <Skeletons />
          ) : mine.length === 0 ? (
            <EmptyState
              icon={Bot}
              title="No assistants yet"
              body="Create one for a job you do often: a brand writer, a tax helper, a code reviewer. Give it instructions, starters and the documents it should know."
              action={<button type="button" onClick={() => void openBuilder({ mode: 'new' })} className={BTN_PRIMARY}><Plus className="size-3.5" aria-hidden="true" /> Create your first assistant</button>}
            />
          ) : (
            <ul className={GRID} aria-label="My assistants">{mine.map(card)}</ul>
          )}
        </section>
      )}

      {(tab === 'shared' || isKid) && (
        <section aria-labelledby="assistants-shared-title">
          <h2 id="assistants-shared-title" className="sr-only">Shared with me</h2>
          {listsError && !lists ? (
            <LoadErrorState message="Couldn't load the assistants shared with you." onRetry={() => void loadLists()} retrying={listsLoading} />
          ) : listsLoading && !lists ? (
            <Skeletons />
          ) : shared.length === 0 ? (
            <EmptyState
              icon={Users}
              title="Nothing shared with you yet"
              body={isKid
                ? 'When a parent shares an assistant with you, it shows up here.'
                : 'When someone shares an assistant with you, or with a group you are in, it shows up here.'}
            />
          ) : (
            <ul className={GRID} aria-label="Assistants shared with me">{shared.map(card)}</ul>
          )}
        </section>
      )}

      {tab === 'gallery' && !isKid && (
        <section aria-labelledby="assistants-gallery-title">
          <h2 id="assistants-gallery-title" className="sr-only">Org gallery</h2>
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <div className="relative min-w-[200px] flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-3" aria-hidden="true" />
              <label htmlFor="assistants-gallery-search" className="sr-only">Search the gallery</label>
              <input
                id="assistants-gallery-search"
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search assistants in your workspace"
                className="w-full rounded-md border border-line bg-transparent py-1.5 pl-8 pr-2.5 text-sm text-ink outline-none placeholder:text-ink-3 focus:border-brand-ring"
              />
            </div>
            {gallery && <span className="text-[11.5px] tabular-nums text-ink-3" aria-live="polite">{gallery.total} assistant{gallery.total === 1 ? '' : 's'}</span>}
          </div>
          {galleryError && !gallery ? (
            <LoadErrorState message="Couldn't load the gallery." onRetry={() => void loadGallery(query, 0)} retrying={galleryLoading} />
          ) : !gallery ? (
            <Skeletons />
          ) : gallery.items.length === 0 ? (
            <EmptyState
              icon={Globe2}
              title={query.trim() ? 'No assistants match' : 'The gallery is empty'}
              body={query.trim()
                ? 'Try another word, or clear the search.'
                : 'When someone in your workspace publishes an assistant ("Who can use it: My workspace"), it appears here for everyone to use.'}
            />
          ) : (
            <>
              <ul className={GRID} aria-label="Org gallery">{gallery.items.map(card)}</ul>
              {gallery.nextOffset !== null && (
                <div className="mt-4 flex justify-center">
                  <button type="button" onClick={() => void loadGallery(query, gallery.nextOffset!)} disabled={galleryLoading} className={BTN_GHOST}>
                    {galleryLoading && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} Show more
                  </button>
                </div>
              )}
              {galleryError && <p role="alert" className="mt-3 text-center text-[12px] text-destructive">Couldn&apos;t load more. Try again.</p>}
            </>
          )}
        </section>
      )}

      <ShareAssistantDialog
        assistant={sharing}
        open={sharing !== null}
        onOpenChange={(o) => { if (!o) setSharing(null); }}
        onVisibilityChange={setVisibility}
      />

      <AlertDialog open={deleting !== null} onOpenChange={(o) => { if (!o) setDeleting(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleting?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              It disappears for everyone it is shared with. Chats that used it keep their history and continue as normal chats. This can&apos;t be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmDelete()} className="bg-destructive text-white hover:bg-destructive/90">Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
