/**
 * AdminTab — regression pins for Phase 2A fixes:
 *  - literal JSX template typo `n=${r.runsSampled}`
 *  - last-admin deactivation guard checks role === 'ADMIN' and active admin count <= 1
 *  - API Costs load failure shows LoadErrorState + Retry instead of a blank panel
 *  - text-destructive-foreground on destructive delete button (no text-white)
 *  - responsive multi-column grids (`grid-cols-1 sm:grid-cols-...`)
 *  - updated /instances path and "Deep research" label (no "Patience 4")
 *  - OrgAdminSection mounted under Workspaces tab alongside White-label + Licence
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SRC = readFileSync(fileURLToPath(new URL('./AdminTab.tsx', import.meta.url)), 'utf8');

describe('AdminTab regression pins', () => {
  it('interpolates runsSampled inside the template literal (no literal n={r.runsSampled})', () => {
    expect(SRC).toContain('mean run (n=${r.runsSampled})');
    expect(SRC).not.toContain('mean run (n={r.runsSampled})');
  });

  it('checks last-admin deactivation by ADMIN role and <= 1 active admin remaining', () => {
    expect(SRC).toContain("confirmDeactivateUser?.role === 'ADMIN'");
    expect(SRC).toContain("users.filter(x => x.role === 'ADMIN' && x.isActive).length <= 1");
    expect(SRC).not.toContain("users.find(x => x.role === 'ADMIN')?.email");
  });

  it('renders an explicit error + Retry state when apiCosts fails to load', () => {
    expect(SRC).toContain("{section === 'costs' && !apiCosts && (");
    expect(SRC).toContain('<LoadErrorState');
    expect(SRC).toContain('onRetry={() => void retryApiCosts()}');
  });

  it('uses text-destructive-foreground instead of text-white on the destructive delete action', () => {
    expect(SRC).not.toContain('bg-destructive hover:bg-destructive/90 text-white');
    expect(SRC).toContain('bg-destructive hover:bg-destructive/90 text-destructive-foreground');
  });

  it('uses responsive breakpoints on API Costs grids so narrow viewports do not crush columns', () => {
    expect(SRC).not.toContain('className="grid grid-cols-4 gap-3"');
    expect(SRC).not.toContain('className="grid grid-cols-2 gap-4"');
    expect(SRC).toContain('grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3');
    expect(SRC).toContain('grid-cols-1 sm:grid-cols-2 gap-4');
  });

  it('uses updated /instances path and plain Deep research label', () => {
    expect(SRC).toContain('the full browser lives at /instances.');
    expect(SRC).not.toContain('/crossmodel/instances');
    expect(SRC).toContain('Max deep research queries per user per day.');
    expect(SRC).not.toContain('Patience 4');
  });

  it('mounts OrgAdminSection under a Workspaces tab alongside White-label and Licence', () => {
    expect(SRC).toContain("import { OrgAdminSection } from '../admin/OrgAdminSection';");
    const decl = /^type AdminSection = (.+);$/m.exec(SRC);
    expect(decl).toBeTruthy();
    expect(decl![1]).toMatch(/'workspaces'/);
    expect(SRC).toContain("{ id: 'workspaces', label: 'Workspaces'");
    expect(SRC).toContain("{section === 'workspaces' && <OrgAdminSection token={accessToken} />}");
  });

  it('splits the Endpoints section into four clean sub-tabs (Endpoints, Model roles, Serving plans, Decision gate Advanced)', () => {
    expect(SRC).toContain("type EndpointsSubTab = 'endpoints' | 'roles' | 'plans' | 'decision';");
    expect(SRC).toContain('data-testid="endpoints-subtabs"');
    expect(SRC).toContain("data-testid={`endpoints-subtab-${tab.id}`}");
    expect(SRC).toContain("{endpointsTab === 'endpoints' && <ModelEndpointsSection />}");
    expect(SRC).toContain("{endpointsTab === 'roles' && <ModelRolesSection mode=\"roles\" onOpenDecisionGate={() => setEndpointsTab('decision')} />}");
    expect(SRC).toContain("{endpointsTab === 'plans' && <ServingPlansPanel />}");
    expect(SRC).toContain("{endpointsTab === 'decision' && <ModelRolesSection mode=\"decision\" />}");
  });
});
