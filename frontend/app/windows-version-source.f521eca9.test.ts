/**
 * f521eca9 (2026-11-09) — a correct 1.0.4 install that says it is 1.0.2.
 *
 * THE MISHAP. The owner downloaded the newest Digby Windows Setup.exe,
 * installed it, and the app still reported an update error: "you have 1.0.2,
 * 1.0.4 is available". He then uninstalled, deleted AppData, and reinstalled —
 * Windows Uninstall Programs showed Digby 1.0.4, and the launched app still
 * said 1.0.2. The earlier shell.exe/node.exe lock failure (bb3bf7a1) was fixed;
 * this was a DIFFERENT defect, and it shipped inside the artifact that was
 * "byte-verified" as 1.0.4.
 *
 * THE ROOT CAUSE. windows-shell/Digby.Shell.csproj carried
 *
 *     <Version>1.0.4</Version>
 *     <AssemblyVersion>1.0.2.0</AssemblyVersion>
 *     <FileVersion>1.0.2.0</FileVersion>
 *
 * The two numeric stamps were set once at 1.0.2 and never moved again, while
 * <Version> (which drives the NSIS DisplayVersion and the feed) was bumped
 * 1.0.3 and 1.0.4. The shell reports its own version from the ASSEMBLY version
 * — Program.AppVersion is `Assembly.GetName().Version.ToString(3)` — and the
 * update gate is `IsNewer(feed.Version, Program.AppVersion)`. So on a perfectly
 * installed 1.0.4: DisplayVersion 1.0.4, exe file version 1.0.2.0, runtime
 * version "1.0.2", and the feed's 1.0.4 was newer than 1.0.2 FOREVER. Nothing
 * was stale — the app was correctly reporting a number the build had lied to it
 * about.
 *
 * WHY THIS SUITE IS SOURCE-LEVEL. dotnet/makensis exist only on the
 * windows-latest runner, so the C# and the produced EXE cannot be executed here
 * (the same constraint windows-feed-pins and windows-shell-bootstrap-pins were
 * designed around). What CAN be pinned on Linux is the CONTRACT that produced
 * the lie — and, below, the version arithmetic the gate performs, run against
 * the versions actually read out of the source tree.
 *
 * The empirical half of the fix lives in .github/workflows/windows.yml: a build
 * step reads the PUBLISHED exe's real FileVersion and fails the build when it
 * disagrees with the installer's APPVERSION. A source pin alone could not have
 * caught this, because nothing compared the source version to the BINARY.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const CSPROJ = read('../../windows-shell/Digby.Shell.csproj');
const PROGRAM = read('../../windows-shell/Program.cs');
const BRIDGE = read('../../windows-shell/Bridge.cs');
const UPDATE_CHECK = read('../../windows-shell/UpdateCheck.cs');
const NSI = read('../../windows-shell/installer/digby.nsi');
const CI = read('../../.github/workflows/windows.yml');
const FEED = JSON.parse(read('../public/windows-latest.json')) as {
  version: string;
  url: string;
};

const csprojVersion = /<Version>(\d+\.\d+\.\d+)<\/Version>/.exec(CSPROJ)?.[1] ?? '';
const nsiVersion = /!define\s+APPVERSION\s+"([^"]+)"/.exec(NSI)?.[1] ?? '';

/** The version stamp of a csproj element, or null when the element is absent. */
const stampOf = (src: string, element: string): string | null => {
  const m = new RegExp(`<${element}>([^<]*)</${element}>`).exec(src);
  return m ? m[1].trim() : null;
};

/**
 * What the .NET SDK derives when AssemblyVersion / FileVersion are left unset:
 * AssemblyVersion = <Version> with any prerelease/build suffix dropped, padded
 * to four parts with zeros. That value is what `Assembly.GetName().Version`
 * returns, i.e. exactly what Program.AppVersion reports and the update gate
 * compares against.
 */
const deriveAssemblyVersion = (version: string): string => {
  const core = version.split('-')[0].split('+')[0];
  const parts = core.split('.');
  while (parts.length < 4) parts.push('0');
  return parts.slice(0, 4).join('.');
};

/**
 * The version stamps the csproj ACTUALLY defines, resolved the way the SDK
 * would: a literal is taken as-is, `$(Version)` (or an absent element) means
 * "derive from <Version>".
 *
 * This is deliberately NOT "assume absent → derive". The first version of this
 * suite derived unconditionally, which made the two behaviour assertions
 * tautologies: on the broken tree (literals reinstated) the helper still
 * computed 1.0.4 from <Version> and the tests passed while the defect was
 * present. Peer review caught it; the helper now reads the DECLARED stamp so a
 * reinstated literal flows through to the assertions.
 */
const effectiveStamp = (element: string): string => {
  const declared = stampOf(CSPROJ, element);
  if (declared !== null && !declared.includes('$(')) {
    return declared; // a literal — exactly the defect shape
  }
  return deriveAssemblyVersion(csprojVersion);
};

/** ToString(3) — the three-segment form Program.AppVersion reports. */
const reportableVersion = (assemblyVersion: string): string =>
  assemblyVersion.split('.').slice(0, 3).join('.');

/**
 * The shell's update comparison — the port of UpdateCheck.IsNewer, transcribed
 * here so the GATE can be exercised with the real versions from the tree.
 */
const isNewer = (a: string, b: string): boolean => {
  const parse = (v: string): number[] =>
    v ? v.split('.').map((s) => (Number.isFinite(parseInt(s, 10)) ? parseInt(s, 10) : 0)) : [];
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = i < pa.length ? pa[i] : 0;
    const y = i < pb.length ? pb[i] : 0;
    if (x !== y) return x > y;
  }
  return false;
};

describe('f521eca9 — the shell version stamps cannot be hardcoded', () => {
  it('reads a well-formed <Version> (the ONE number a release bumps)', () => {
    expect(csprojVersion, 'csproj <Version> unreadable').toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('does NOT hardcode <AssemblyVersion> or <FileVersion> to a literal', () => {
    // THE DEFECT ITSELF. A literal here is a second source of truth that the
    // release checklist never touched — it is how "1.0.4" shipped reporting
    // "1.0.2". Leaving them unset makes the SDK derive both from <Version>.
    // Referencing $(Version) is the only acceptable way to set them, because
    // it keeps a single source.
    for (const element of ['AssemblyVersion', 'FileVersion']) {
      const stamp = stampOf(CSPROJ, element);
      if (stamp !== null) {
        expect(stamp, `<${element}> must reference $(Version), not a literal`).toContain(
          '$(Version)',
        );
      }
    }
  });

  it('the ASSEMBLY version the shell will report is the release version', () => {
    // The concrete assertion the shipped artifact failed.
    //
    // This MUST read the effective (declared) stamp and NOT skip when a literal
    // is present — an earlier version of this test self-skipped on exactly the
    // broken tree it was written for and stayed green there (peer review).
    const reported = reportableVersion(effectiveStamp('AssemblyVersion'));
    expect(reported).toBe(csprojVersion);
    // The bug in one line: the shipped pair produced "1.0.2" while <Version>
    // was 1.0.4. Pin that shape out permanently.
    expect(reported).not.toBe('1.0.2');
  });

  it('the exe FILE version is the release version too (what Windows shows)', () => {
    const fileCore = effectiveStamp('FileVersion').split('.').slice(0, 3).join('.');
    expect(fileCore).toBe(csprojVersion);
  });
});

describe('f521eca9 — the runtime version source is the assembly, not a constant', () => {
  it('Program.AppVersion reads the assembly version', () => {
    const block = /internal static string AppVersion =>[\s\S]*?;/.exec(PROGRAM)?.[0] ?? '';
    expect(block, 'Program.AppVersion not found').not.toBe('');
    expect(block).toContain('GetName().Version');
    // A hardcoded fallback literal is how a shell silently freezes its version.
    // The fallback may only be a last-resort default, never the reported value
    // when the assembly carries one — so pin that the assembly read comes first.
    expect(block.indexOf('GetName().Version')).toBeLessThan(block.indexOf('??'));
  });

  it('the bridge advertises that same value (one version, every surface)', () => {
    expect(BRIDGE).toContain('Program.AppVersion');
    // No second literal hiding in the injected JS. The C# source emits an
    // ESCAPED quote (\"), so the pattern must allow backslashes BEFORE the
    // quote — the first version of this regex allowed them only after it and
    // could never match, making the assertion decorative (peer review).
    expect(BRIDGE).not.toMatch(/version:\s*\\*"\d+\.\d+\.\d+/);
    // Positive control: the pattern DOES fire on the shape a literal would
    // take, so this pin cannot silently rot into a tautology again.
    expect('version: \\"1.0.5\\"').toMatch(/version:\s*\\*"\d+\.\d+\.\d+/);
  });

  it('the update gate compares the feed against that same value', () => {
    // UpdateCheck must not invent its own version; if it did, the prompt could
    // fire regardless of what the app reports.
    expect(UPDATE_CHECK).toMatch(/IsNewer\(\s*feed\.Version\s*,\s*Program\.AppVersion\s*\)/);
    // No hardcoded release literal in the update path's CODE. Comments are
    // stripped first: IsNewer's doc block legitimately illustrates the
    // comparison with "1.2"/"1.2.0"/"1.10"/"1.9".
    const code = UPDATE_CHECK.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(code).not.toMatch(/["']\d+\.\d+\.\d+["']/);
  });
});

describe('f521eca9 — the four surfaces agree on one version', () => {
  it('nsis APPVERSION == csproj <Version> == feed version', () => {
    expect(nsiVersion, 'NSIS APPVERSION unreadable').toMatch(/^\d+\.\d+\.\d+$/);
    expect(nsiVersion).toBe(csprojVersion);
    expect(FEED.version).toBe(csprojVersion);
  });

  it('the exe file/assembly version the SDK derives == APPVERSION (DisplayVersion)', () => {
    // DisplayVersion is written straight from APPVERSION (digby.nsi). The exe's
    // own stamps are what the shell reports at runtime. All three must be one
    // number — this is the assertion whose absence shipped the mismatch.
    expect(NSI).toMatch(/DisplayVersion"\s+"\$\{APPVERSION\}"/);
    const derivedReportable = reportableVersion(deriveAssemblyVersion(csprojVersion));
    expect(derivedReportable).toBe(nsiVersion);
    expect(derivedReportable).toBe(FEED.version);
  });

  it('BEHAVIOR: a freshly installed build does NOT see the feed as newer', () => {
    // The owner's exact symptom, exercised end-to-end over the versions read
    // out of this tree: install <Version>, report the assembly version, compare
    // against the feed. Before the fix this returned TRUE (→ "1.0.4 is
    // available, you have 1.0.2"); it must now be FALSE (→ no prompt).
    const installed = reportableVersion(effectiveStamp('AssemblyVersion'));
    expect(installed).toBe(csprojVersion);
    expect(isNewer(FEED.version, installed)).toBe(false);
  });

  it('BEHAVIOR: the gate still fires for a genuinely older build', () => {
    // Guard against "fixing" the prompt by breaking the comparison entirely —
    // a 1.0.2 install must still be told about 1.0.4.
    expect(isNewer('1.0.4', '1.0.2')).toBe(true);
    expect(isNewer('1.0.4', '1.0.3')).toBe(true);
    expect(isNewer('1.0.4', '1.0.4')).toBe(false);
    // Dotted-NUMERIC, not lexical (the macOS parity rule).
    expect(isNewer('1.10', '1.9')).toBe(true);
    expect(isNewer('1.2', '1.2.0')).toBe(false);
  });

  it('REGRESSION REPLAY: the shape that shipped (stamps frozen at 1.0.2) trips the gate', () => {
    // Replay of the defect against the same arithmetic: with the old hardcoded
    // pair, the install reported 1.0.2 while the feed was 1.0.4. If a future
    // change reintroduces a second, unmoved version stamp, the assertions above
    // fail; this one documents the failure mode they are protecting.
    // Reproduce the shipped pair the only way the tree can express it — as a
    // declared literal — and show the gate fires. Reads the real <Version>, so
    // a reintroduced literal changes the result of this assertion's sibling
    // above rather than leaving it green.
    const shippedPair = '1.0.2.0'; // the literal the 1.0.4 csproj carried
    expect(reportableVersion(shippedPair)).toBe('1.0.2');
    expect(isNewer(csprojVersion, reportableVersion(shippedPair))).toBe(true);
  });
});

describe('f521eca9 — the build gate that measures the BINARY stays wired', () => {
  it('CI reads the published exe FileVersion and compares it to APPVERSION', () => {
    // Source pins cannot see the compiled artifact. This step is the only thing
    // that would have caught a source/binary split BEFORE the installer was
    // published — deleting it re-opens the exact hole this ticket came from.
    const step = /- name: Verify the published shell's file version[\s\S]*?(?=\n {6}- name:|\n {2}[a-z-]+:)/.exec(
      CI,
    )?.[0];
    expect(step, 'the binary version gate step is missing from windows.yml').toBeTruthy();
    expect(step ?? '').toContain('VersionInfo');
    expect(step ?? '').toContain('FileVersion');
    expect(step ?? '').toContain('APPVERSION');
    expect(step ?? '').toContain('throw');
  });

  it('the gate runs AFTER the publish step (it must read the built exe)', () => {
    const publishAt = CI.indexOf('Publish the shell (self-contained, win-x64)');
    const gateAt = CI.indexOf("Verify the published shell's file version");
    expect(publishAt).toBeGreaterThan(-1);
    expect(gateAt).toBeGreaterThan(publishAt);
  });
});