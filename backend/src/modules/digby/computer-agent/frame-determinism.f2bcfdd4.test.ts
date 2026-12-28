/**
 * Ticket f2bcfdd4 — computer_task frame observation was NONDETERMINISTIC.
 *
 * THE MISHAP (owner report via an agent, 2026-11-07 19:05-19:10Z, paired Windows
 * box examplelabtenant-msi-win, agent v0.9.1). 4/4 `computer_task` dispatches failed to
 * return the CURRENT frame's text, in three distinct ways:
 *
 *   1. Two returned NO report at all (13 frames captured, noChangeStrikes=1;
 *      the second one deliberately left the console open — still nothing). The
 *      caller held only the async hand-off stub (`att_…`).
 *   2. One returned clean-looking text that provably belonged to a PREVIOUS
 *      run's screen state: the calling script printed a fresh nonce on line 1,
 *      the returned text had no nonce and matched the prior run's output format;
 *      the address bar read /profile/creators/... while the script navigated to
 *      /feed. The surface re-presented an older screen as current.
 *   3. One closed the target window (Ctrl+Shift+K / Alt+F4) before the frame was
 *      ever observed (screen changed 15.9% — the script executed, the output was
 *      never read).
 *
 * Consequence: an unread payload and an unobserved payload were INDISTINGUISHABLE
 * to the calling lane — and #2 is a DATA-INTEGRITY hazard (the same stale-frame
 * re-presentation earlier produced fabricated "memberships" data in that
 * project, caught only because the lane used nonce discipline).
 *
 * THIS SUITE IS THE REPLAY. Each test states the failure class it replays and
 * FAILS on the pre-fix shape:
 *   A. STALE TEXT (#2) — the ToolCache served a prior run's report for an
 *      identical task text. `computer_task` must bypass the cache entirely.
 *   B. NO REPORT (#1) — `computer_task` was async-hand-off eligible, so past
 *      60 s the lane got a "still running" stub. It must run blocking.
 *   C. UNPROVABLE FRESHNESS (#2 again, and the whole ticket's ask) — nothing in
 *      a result named the run that produced it, so "is this the screen I asked
 *      for?" was unanswerable. Every frame and every result must carry the run
 *      nonce, and two runs must never share one.
 *   D. UNOBSERVED FINAL FRAME (#3) — a run whose last action destroyed its own
 *      evidence handed back a pre-action frame as if current. The result must
 *      record whether an end-of-run capture actually succeeded.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(__dirname, '..');

describe('f2bcfdd4 A. STALE TEXT — a live-screen observation is NEVER served from the tool cache', () => {
  it('computer_task is in the never-cache set, and that set is honoured before the cache lookup', () => {
    const executor = readFileSync(join(SRC, 'tool-executor.ts'), 'utf8');

    // The set exists and names the tool.
    expect(executor).toMatch(/const NEVER_CACHE_TOOL_NAMES = new Set\(\[[^\]]*'computer_task'/);

    // The bypass must run BEFORE the cache is consulted, exactly like the
    // document-tool bypass it is modelled on. Pre-fix, `computer_task` reached
    // `this.cache.get(key)` and a second identical dispatch returned the first
    // dispatch's report verbatim — failure #2.
    const bypassAt = executor.indexOf('NEVER_CACHE_TOOL_NAMES.has(toolName)');
    const cacheGetAt = executor.indexOf('const cached = this.cache.get(key)');
    expect(bypassAt).toBeGreaterThan(-1);
    expect(cacheGetAt).toBeGreaterThan(-1);
    expect(bypassAt).toBeLessThan(cacheGetAt);
  });

  it('browser_task is deliberately NOT in the never-cache set (multi-model dedupe stays its contract)', () => {
    const executor = readFileSync(join(SRC, 'tool-executor.ts'), 'utf8');
    const setLine = executor.match(/const NEVER_CACHE_TOOL_NAMES = new Set\(\[([^\]]*)\]/);
    expect(setLine).toBeTruthy();
    expect(setLine![1]).not.toContain('browser_task');
  });
});

describe('f2bcfdd4 B. NO REPORT — computer_task runs BLOCKING, never handed off', () => {
  it('it is not in the async-eligible class, and the set is closed', async () => {
    const mod = await import('../platform/async-tool-calls');
    expect([...mod.ASYNC_TOOL_ELIGIBLE_CLASSES]).not.toContain('computer_task');
    expect(mod.isAsyncToolEligibleClass('computer_task')).toBe(false);
    // The other long-capable classes keep their hand-off.
    expect(mod.isAsyncToolEligibleClass('run_command')).toBe(true);
    expect(mod.isAsyncToolEligibleClass('browser_task')).toBe(true);
    expect(mod.isAsyncToolEligibleClass('wait_for_chat')).toBe(true);
  });

  it('planAsyncToolCall reports not_in_class, so the loop can never park it behind an att_ stub', async () => {
    const mod = await import('../platform/async-tool-calls');
    // Even with the retired switch's production value `apply` inlined (RSW-1
    // tranche 9a) — the strictest setting — the call is never handed off. Pre-fix
    // this returned eligible:true and the lane held only the "started — still
    // running after 60s" stub when the run ended.
    const plan = mod.planAsyncToolCall({
      tool: 'computer_task',
      args: { task: 'read the open console output' },
    });
    expect(plan.eligible).toBe(false);
    expect(plan.reason).toBe('not_in_class');
    expect(plan.applied).toBe(false);
  });
});

describe('f2bcfdd4 C. UNPROVABLE FRESHNESS — every run is identified by a nonce', () => {
  const loop = readFileSync(join(SRC, 'computer-agent', 'computer-loop.ts'), 'utf8');
  const types = readFileSync(join(SRC, 'computer-agent', 'types.ts'), 'utf8');

  it('the nonce is minted ONCE per run from the harness RNG, never from the device clock', () => {
    expect(loop).toMatch(/const runNonce = `ct_\$\{randomBytes\(\d+\)\.toString\('hex'\)\}`/);
    expect(loop).toMatch(/import \{ randomBytes \} from "crypto"/);
  });

  it('it is stamped on EVERY frame the run captures, including replays', () => {
    // Fresh captures: inside stampFrame's provenance literal.
    const stampAt = loop.indexOf('const stampFrame = (o: ComputerObservation)');
    expect(stampAt).toBeGreaterThan(-1);
    const stampBody = loop.slice(stampAt, stampAt + 1200);
    expect(stampBody).toMatch(/runNonce,|runNonce:/);

    // Replays keep the CAPTURING run's nonce — a re-served older frame still
    // belongs to this run, and must not read as another run's frame.
    expect(loop).toMatch(/runNonce: base\?\.runNonce \?\? runNonce/);
  });

  it('it rides the result envelope AND the frame-provenance summary', () => {
    // Envelope: the terminal return carries runNonce.
    expect(loop).toMatch(/elapsed: Date\.now\(\) - started,\s*\n\s*steps,\s*\n(?:\s*\/\/[^\n]*\n)*\s*runNonce,/);
    // Provenance summary.
    expect(loop).toMatch(/lastCapturedAt: lastFrameCapturedAt,\s*\n\s*\/\*\* Ticket f2bcfdd4[^\n]*\n\s*runNonce,/);
    // Types declare both: the frame's provenance field and the result-level
    // summary. A frame without a producing run must not typecheck.
    const provenanceAt = types.indexOf('export interface ComputerFrameProvenance');
    expect(provenanceAt).toBeGreaterThan(-1);
    const provenanceBody = types.slice(provenanceAt, types.indexOf('}', provenanceAt));
    expect(provenanceBody).toMatch(/runNonce: string;/);
    // Result-level summary (inline in ComputerAgentResult.frameProvenance).
    const resultProvAt = types.indexOf('frameProvenance?: {');
    const resultProvBody = types.slice(resultProvAt, types.indexOf('};', resultProvAt));
    expect(resultProvBody).toMatch(/runNonce: string;/);
  });

  it('EVERY early-return result carries it too — a refusal is attributable to the run that asked', () => {
    // capability gate / vision unconfigured / lock-login refusal / busy / first
    // screenshot failed (x2). All of them built a `steps: 0` result.
    const zeroSteps = loop.match(/steps: 0,\s*\n\s*runNonce,/g) ?? [];
    const zeroStepsTotal = loop.match(/steps: 0,/g) ?? [];
    expect(zeroStepsTotal.length).toBeGreaterThanOrEqual(4);
    expect(zeroSteps.length).toBe(zeroStepsTotal.length);
  });

  it('the tool-result HEADER the calling model reads carries the run id first', () => {
    const executor = readFileSync(join(SRC, 'tool-executor.ts'), 'utf8');
    expect(executor).toMatch(/const runLine = result\.runNonce \? ` · run: \$\{clean\(result\.runNonce\)\}` : '';/);
    // It must appear in the header BEFORE the narration label.
    const headerAt = executor.indexOf('${runLine}${macLine}');
    expect(headerAt).toBeGreaterThan(-1);
  });
});

describe('f2bcfdd4 D. UNOBSERVED FINAL FRAME — the end-of-run screen is always recorded', () => {
  const loop = readFileSync(join(SRC, 'computer-agent', 'computer-loop.ts'), 'utf8');
  const types = readFileSync(join(SRC, 'computer-agent', 'types.ts'), 'utf8');
  const executor = readFileSync(join(SRC, 'tool-executor.ts'), 'utf8');

  it('a final screenshot covers the run when its last dispatch left no readable frame', () => {
    const finalAt = loop.indexOf('THE FINAL-FRAME GUARANTEE');
    expect(finalAt).toBeGreaterThan(-1);
    // Only an UNFRAMED last dispatch earns the extra capture — the healthy path
    // already holds a frame of its final state, and an unconditional capture
    // would add a device round-trip per run (and rewrite the dispatch sequence
    // computer-agent.test.ts / computer-uia.test.ts pin).
    const body = loop.slice(finalAt, finalAt + 3400);
    // f2bcfdd4 review A4: the decision moved into the pure leaf
    // final-frame-claim.ts (behaviourally tested in
    // final-frame-claim.f2bcfdd4.test.ts) precisely because THIS kind of
    // source-pin is what let a dead carve-out pass the first cut. What stays
    // pinned here is only the wiring: the loop consults the leaf, and the
    // leaf's 'capture-needed' verdict is the only thing that earns the grab.
    expect(body).toContain('const claim = finalFrameClaim({ haveFrame, unframedDispatch, lastDispatch })');
    expect(body).toContain('claim.kind === "capture-needed"');
    expect(body).toContain('stampFrame(await driver.execute({ name: "screenshot" }))');
    // Lock still held: the capture must precede the finally-release.
    const releaseAt = loop.indexOf('await releaseComputerUseLock(userId, lockToken');
    expect(releaseAt).toBeGreaterThan(finalAt);
  });

  it('uia_tree is not counted as an unobserved screen (it is TEXT by design)', () => {
    expect(loop).toMatch(/action\.name !== "uia_tree"/);
  });

  // Adversarial review B-1 (2026-11-07). The probe path dispatches the Escape
  // CLEANUP and then, on a left-moved focus, a FOCUS RESTORE *after* it. Both
  // are inputs; only the first carried the `unframedDispatch` guard, so a
  // landed restore whose capture failed left the flag at the cleanup's `false`,
  // `covered` computed true, and the result claimed `finalFrame.ok:true` for a
  // frame predating the run's real last input — the exact unobserved-output
  // class this field exists to name. Pinned by POSITION: every `driver.execute`
  // input dispatch on the probe path must be followed by a guard before the
  // next one, so no future input can be added unguarded.
  it('EVERY probe-path input after the cleanup is covered — including the focus restore (review B-1)', () => {
    const cleanupAt = loop.indexOf('reasoning: "harness probe cleanup"');
    expect(cleanupAt).toBeGreaterThan(-1);
    // NOTE: the probe path has TWO `harness probe restore` dispatches. The
    // passed-leg one (~:2110) is dispatched BEFORE the cleanup, so the cleanup's
    // own guard covers it. The one that needs its own guard is the restore
    // dispatched AFTER the cleanup — search from cleanupAt, not from 0.
    const restoreAt = loop.indexOf('reasoning: "harness probe restore"', cleanupAt);
    expect(restoreAt).toBeGreaterThan(cleanupAt);
    // The restore is dispatched AFTER the cleanup, so it needs its own guard —
    // not the cleanup's. Take a generous window: the guarded block carries
    // explanatory comments, so a tight slice would miss its own catch.
    const block = loop.slice(restoreAt, restoreAt + 4000);
    expect(block).toContain('if (!back?.frame?.seq) unframedDispatch = true;');
    // The THROW path is equally unobserved: the device may have received the
    // input with no pixels read back at all. Assert the flag is set INSIDE the
    // catch — it is set just before the warn, so anchor on the catch opening and
    // take the span up to and including the warn line.
    const catchAt = block.indexOf('} catch (e: any) {');
    expect(catchAt).toBeGreaterThan(-1);
    const warnAt = block.indexOf('probe focus-restore failed to dispatch', catchAt);
    expect(warnAt).toBeGreaterThan(catchAt);
    const catchBlock = block.slice(catchAt, warnAt);
    expect(catchBlock).toContain('unframedDispatch = true;');
  });

  it('a capture failure is recorded honestly and NEVER throws the task away', () => {
    const finalAt = loop.indexOf('THE FINAL-FRAME GUARANTEE');
    const body = loop.slice(finalAt, finalAt + 4200);
    expect(body).toMatch(/ok: false,/);
    expect(body).toContain('catch (e: any)');
    // The whole block is guarded — an unread screen must not fail a finished run.
    expect(body).toMatch(/logger\.warn\([\s\S]*?final-frame capture failed/);
  });

  it('the result type exposes the final frame and the header reports its verdict', () => {
    expect(types).toMatch(/finalFrame\?: \{/);
    // f2bcfdd4 review A4: `ok` (a frame exists after the last action) and
    // `outputObserved` (that frame SHOWS what the action produced) are
    // different claims, and the ticket's cause (3) is exactly the case where
    // they diverge. Both must be on the type, and the caveat is how a caller
    // reads WHY the output was not observed.
    expect(types).toMatch(/ok: boolean;/);
    expect(types).toMatch(/outputObserved\?: boolean;/);
    expect(types).toMatch(/caveat\?: string;/);
    expect(types).toMatch(/error\?: string;/);
    // The calling model must be told when the capture FAILED — silence is the
    // defect (#3: "output never read" read as success).
    expect(executor).toMatch(/final frame: captured seq=/);
    expect(executor).toMatch(/final frame: CAPTURE FAILED/);
    // ...and when a capture SUCCEEDED but its output was never observed.
    expect(executor).toMatch(/OUTPUT NOT OBSERVED/);
  });
});