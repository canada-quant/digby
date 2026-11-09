'use client';

/**
 * `useCurrentOrg` — which organization does this admin panel act on?
 *
 * Extracted from `OrgBrandingSection` (2026-11-08, todo 63514e72) when the
 * licence panel needed the same answer. Resolved from the caller's OWN
 * memberships (`GET /orgs`, scoped by userId, no widening parameter) — the same
 * source the tenant switcher uses — so a panel can never be pointed at a
 * workspace the admin is not a member of. The default membership wins, matching
 * the backend's overlay resolver.
 *
 * Deliberately NOT an org id passed down through props or a URL param: the
 * frontend has no org context, so there is no org parameter to tamper with.
 */

import { useEffect, useState } from 'react';

export interface CurrentOrg {
  orgId: string | null;
  orgName: string | null;
  error: string | null;
}

export function useCurrentOrg(): CurrentOrg {
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgName, setOrgName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/crossmodel/orgs', { credentials: 'same-origin' });
        if (!res.ok) throw new Error(`Could not load workspaces (${res.status})`);
        const json = await res.json();
        const orgs: Array<{ id: string; name: string; isDefault?: boolean }> = json?.data?.orgs ?? [];
        if (cancelled) return;
        const picked = orgs.find((o) => o.isDefault) ?? orgs[0] ?? null;
        setOrgId(picked?.id ?? null);
        setOrgName(picked?.name ?? null);
        if (!picked) setError('You are not a member of any workspace.');
      } catch (e: any) {
        if (!cancelled) setError(e?.message ?? 'Could not load workspaces.');
      }
    })();
    return () => { cancelled = true; };
  }, []);

  return { orgId, orgName, error };
}