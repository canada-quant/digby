'use client';

/**
 * Account → Saved logins (AGT-4) — the sign-ins the browser agent may reuse.
 *
 * A login lands here only when the user ticked "Save this login" on the
 * private sign-in form in a chat (never from a ghost chat). One per site. The
 * password is encrypted on the server and never sent back: this list shows the
 * site, the username and when Digby last used it. Digby asks before each reuse
 * unless the user chose "Always for this site" — which "Ask every time" undoes.
 *
 * Same shape as the Prompts / Skills tabs: loading, empty and error states,
 * delete behind an inline confirm. Child accounts never reach this tab.
 */

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { KeySquare, Loader2, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { relativeTime } from '@/lib/relative-time';
import { browserAgentApi, browserAgentErrorMessage, httpStatus, type SavedLogin } from '@/lib/api/browser-agent';

const BTN_GHOST =
  'inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs hover:bg-muted disabled:opacity-40';
const ICON_BTN = 'rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground';

/** "Last used 3 days ago" / "Never used yet". Pure. */
export function lastUsedLabel(lastUsedAt: string | null): string {
  return lastUsedAt ? `Last used ${relativeTime(lastUsedAt)}` : 'Never used yet';
}

export function SavedLoginsTab() {
  const [logins, setLogins] = useState<SavedLogin[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = () => {
    setLoading(true);
    setLoadError(false);
    browserAgentApi.listSavedLogins()
      .then(setLogins)
      .catch(() => setLoadError(true))
      .finally(() => setLoading(false));
  };
  useEffect(() => { load(); }, []);

  const drop = (id: string) => setLogins((cur) => (cur ?? []).filter((l) => l.id !== id));

  const remove = async (l: SavedLogin) => {
    setBusy(l.id);
    try {
      await browserAgentApi.deleteSavedLogin(l.id);
      drop(l.id);
      toast.message(`Deleted the saved login for ${l.host}`);
    } catch (err) {
      if (httpStatus(err) === 404) drop(l.id);
      else toast.error(browserAgentErrorMessage(err, 'Could not delete the saved login.'));
    } finally {
      setBusy(null);
      setConfirmingDelete(null);
    }
  };

  const toggleUnattended = async (l: SavedLogin, allow: boolean) => {
    setBusy(l.id);
    try {
      await browserAgentApi.setUnattended(l.id, allow);
      setLogins((cur) => (cur ?? []).map((x) => (x.id === l.id ? { ...x, allowUnattended: allow } : x)));
      toast.message(allow
        ? `Scheduled and background runs may now sign in to ${l.host}`
        : `Scheduled and background runs will not sign in to ${l.host}`);
    } catch (err) {
      toast.error(browserAgentErrorMessage(err, 'Could not change that setting.'));
    } finally {
      setBusy(null);
    }
  };

  const askEveryTime = async (l: SavedLogin) => {
    setBusy(l.id);
    try {
      await browserAgentApi.askEveryTime(l.id);
      setLogins((cur) => (cur ?? []).map((x) => (x.id === l.id ? { ...x, alwaysAllowed: false } : x)));
      toast.message(`Digby will ask before signing in to ${l.host}`);
    } catch (err) {
      toast.error(browserAgentErrorMessage(err, 'Could not change that setting.'));
    } finally {
      setBusy(null);
    }
  };

  if (loading && !logins) {
    return <div className="flex items-center justify-center py-16 text-muted-foreground"><Loader2 className="size-5 animate-spin" aria-label="Loading saved logins" /></div>;
  }

  const list = logins ?? [];
  return (
    <div className="max-w-2xl space-y-6" data-saved-logins-tab>
      <div>
        <div className="mb-1 flex items-center gap-2">
          <KeySquare className="size-4 text-brand-accent" aria-hidden="true" />
          <h2 className="text-sm font-semibold">Saved logins</h2>
        </div>
        <p className="text-xs text-muted-foreground">
          Sign-ins you chose to keep when Digby&apos;s browser asked you to sign in (&ldquo;Save this login&rdquo;). Passwords are
          encrypted and never shown again. Digby asks before it uses one, unless you picked &ldquo;Always for this site&rdquo;.
          A task Digby runs on its own (a schedule or background task) only uses a login you allowed for unattended runs.
          Logins are never saved from a ghost chat.
        </p>
      </div>

      {loadError && !logins ? (
        <LoadErrorState message="Couldn't load your saved logins." onRetry={load} retrying={loading} className="py-6" />
      ) : list.length === 0 ? (
        <p className="text-xs text-muted-foreground">No saved logins. When Digby asks you to sign in to a site, tick &ldquo;Save this login&rdquo; to keep it here.</p>
      ) : (
        <ul className="space-y-1.5" aria-label="Your saved logins">
          {list.map((l) => (
            <li key={l.id} data-saved-login-row={l.host} className="rounded-lg border border-border px-3 py-2.5">
              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium" title={l.origin}>{l.host}</p>
                  <p className="truncate text-[11.5px] text-muted-foreground">
                    {l.username} · {lastUsedLabel(l.lastUsedAt)}
                    {l.alwaysAllowed && <span className="ml-1 rounded-full bg-muted px-1.5 py-0.5 text-[10.5px]">Always allowed</span>}
                  </p>
                </div>
                {l.alwaysAllowed && (
                  <button type="button" onClick={() => void askEveryTime(l)} disabled={busy === l.id} className={BTN_GHOST}>
                    Ask every time
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setConfirmingDelete(l.id)}
                  aria-label={`Delete the saved login for ${l.host}`}
                  title="Delete"
                  className={cn(ICON_BTN, 'hover:text-destructive')}
                >
                  <Trash2 className="size-3.5" />
                </button>
              </div>
              <label className="mt-1.5 flex items-center gap-2 text-[11.5px] text-muted-foreground">
                <input
                  type="checkbox"
                  checked={l.allowUnattended === true}
                  disabled={busy === l.id}
                  onChange={(e) => void toggleUnattended(l, e.target.checked)}
                  className="accent-brand-accent"
                  aria-label={`Use the saved login for ${l.host} on unattended runs`}
                />
                <span>Use on unattended runs (schedules and background tasks) — off: Digby never signs in here without you</span>
              </label>
              {confirmingDelete === l.id && (
                <div role="group" aria-label={`Confirm deleting the saved login for ${l.host}`} className="mt-2 flex flex-wrap items-center gap-2 rounded-md bg-muted/60 px-2.5 py-2 text-xs">
                  <span>Delete the saved login for {l.host}? Digby will ask you to sign in next time.</span>
                  <span className="flex-1" />
                  <button
                    type="button"
                    onClick={() => void remove(l)}
                    disabled={busy === l.id}
                    className="inline-flex items-center gap-1.5 rounded-md bg-destructive px-2.5 py-1 text-xs text-destructive-foreground disabled:opacity-40"
                  >
                    {busy === l.id && <Loader2 className="size-3.5 animate-spin" />} Delete
                  </button>
                  <button type="button" onClick={() => setConfirmingDelete(null)} className={BTN_GHOST}>Cancel</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
