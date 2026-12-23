#!/usr/bin/env node
// Exact-head gate runner.
//
// Reads GitHub METADATA only (PR, check runs, comments, changed files). It never
// checks out or executes the pull request's code — that is the whole reason this
// can run with a write-scoped token from the trusted default branch.
//
// Modes
//   (default)      evaluate + publish the check run + reconcile labels
//   --json         print the verdict as JSON (no writes; safe for local runs)
//   --enable-auto-merge
//                  after a PASS, LAND the merge: refuse native auto-merge (read and
//                  disarm any standing arm, whoever armed it) and PUT the sha-pinned
//                  merge — main() then dispatches maintainer-postmerge on the merge
//                  sha. The flag name is historical: before ticket d25b3e87 it armed
//                  native auto-merge instead (0bae72e6 had already refused that
//                  path on the workflow-file class; d25b3e87 refused it everywhere).
//   --merge        after a PASS, merge at the EXACT head sha (API refuses a moved head)
//                  — operator mode that bypasses the arm machinery (the live-state
//                  read/disarm and its refusal evidence); this workflow never passes it
//
// Exit codes — they differ by mode, because in the WORKFLOW the job's own exit
//   code is itself a published check run on the PR head (see jobExitCode in
//   gate.mjs for the full rationale and its unit tests):
//     --json (local, no writes):   0 pass · 1 block · 2 error
//     publish path (the workflow): 0 verdict DELIVERED (pass or block — the
//         attestation check run on the head carries the block) · 1 verdict NOT
//         delivered, or a block-side disarm failed · 2 error

import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  autoMergeAction,
  classifyMergeFailure,
  evaluate,
  jobExitCode,
  mayMutate,
  mergeArmAnnotation,
  mergeTokenPlan,
  nativeAutoMergeAnnotation,
  nativeRefusalBlocksMerge,
  summarise,
} from '../../.github/maintainer/gate.mjs';
import { api, getCheckRuns, getComments, getCompare, getFiles, getMainHeadSha, getPr, mergeToken, repoRef } from './gh.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');

export function loadPolicy() {
  const path = process.env.MAINTAINER_POLICY || resolve(ROOT, '.github/maintainer/policy.json');
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function prNumberFromEnv() {
  const n = process.env.PR_NUMBER || (process.env.GITHUB_EVENT_PATH && readEventPr());
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) throw new Error('set PR_NUMBER (or run on a pull_request event)');
  return num;
}

/**
 * Resolve the PR to evaluate, including for events that cannot name one directly.
 *
 * `workflow_run` (the CI-completed re-trigger) carries no pull_request object and, for
 * a fork head, an empty `pull_requests` array — so fall back to asking GitHub which open
 * PR owns the head sha. When that is still ambiguous we THROW rather than guess: gating
 * the wrong PR is worse than not gating this event, and the caller sees a red run.
 *
 * A `workflow_run` for a NON-PULL-REQUEST branch (a push to main) is NOT ours to gate and
 * resolves to null. ci.yml runs on `push: [main]` as well as on pull requests, so every
 * main push emits a CI completion; GitHub's `/commits/<sha>/pulls` answers with an open
 * PR whenever that main commit is ALSO the merge-base of a PR branch, and the sha
 * fallback then gated that PR's head against an event about main: the PR was stamped
 * `attestation_missing_for_head`, its auto-merge was DISARMED, and main's own gate run
 * went red (observed 44028398594 on main bbb9da00, which evaluated PR #47; same shape on
 * 44020671639 → #46 and 44021707765/44022133509 → #45). Unresolved is a legitimate
 * outcome — the caller reports it and skips — so a main completion is silent, never red.
 */
export async function resolvePrNumber() {
  // A CI completion for main is the DEFAULT-BRANCH pipeline reporting on a merge; there
  // is no pull request to evaluate, so resolve to null instead of letting the payload's
  // pull_requests[] or the sha fallback pick up whatever open PR happens to share that
  // commit. Checked BEFORE every other source, because a push-to-main completion can
  // carry either shape. GATE_HEAD_SHA (the operator explicit override) still wins.
  if (!process.env.GATE_HEAD_SHA && readEventIsDefaultBranchWorkflowRun()) return null;

  const direct = process.env.PR_NUMBER || (process.env.GITHUB_EVENT_PATH && readEventPr());
  const num = Number(direct);
  if (Number.isFinite(num) && num > 0) return num;

  const sha = process.env.GATE_HEAD_SHA || (process.env.GITHUB_EVENT_PATH && readEventHeadSha());
  if (sha) {
    const bySha = await prNumberForHeadSha(sha);
    if (bySha) return bySha;
  }
  throw new Error(
    'could not resolve a pull request for this event (set PR_NUMBER, or ensure the head sha has exactly one open PR)',
  );
}

/**
 * True when the event is a `workflow_run` completion for the repository's default branch
 * (a push to main), i.e. not a pull-request pipeline at all.
 *
 * Fail-CLOSED on a missing `repository.default_branch`: if we cannot prove the run was
 * the default branch we keep the old behaviour (sha fallback / loud throw) rather than
 * silently skipping a real pull request.
 */
function readEventIsDefaultBranchWorkflowRun() {
  try {
    const ev = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    const wf = ev.workflow_run;
    if (!wf) return false;
    const branch = (wf.event === 'push' && wf.head_branch) || null;
    const def = ev.repository && ev.repository.default_branch;
    if (!branch || !def) return false;
    return branch === def;
  } catch {
    return false;
  }
}

function readEventHeadSha() {
  try {
    const ev = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    if (ev.workflow_run && ev.workflow_run.head_sha) return ev.workflow_run.head_sha;
    return null;
  } catch {
    return null;
  }
}

function readEventPr() {
  try {
    const raw = readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8');
    const ev = JSON.parse(raw);
    if (ev.pull_request && ev.pull_request.number) return ev.pull_request.number;
    if (ev.issue && ev.issue.number) return ev.issue.number;
    // A `workflow_run` event (the CI-completed re-trigger) has no pull_request and no
    // issue object. GitHub populates `workflow_run.pull_requests[]` for same-repository
    // branches; it is empty for fork heads, which is fine — those have no PR number to
    // gate here and fall through to an explicit, loud error rather than a silent skip.
    if (ev.workflow_run) {
      const list = ev.workflow_run.pull_requests || [];
      // Take the number only when it is unambiguous. Two open PRs can share one head sha
      // (e.g. one against main, one against a batch branch); picking [0] blindly could
      // gate/label/disarm the WRONG pull request. The caller falls back to a sha lookup
      // which requires exactly one open PR, and throws rather than guessing.
      if (list.length === 1 && list[0].number) return list[0].number;
    }
    return null;
  } catch {
    return null;
  }
}

/** Resolve the PR for a head sha, for events that cannot name one directly. */
async function prNumberForHeadSha(sha) {
  const { owner, repo } = repoRef();
  // api() returns { status, body, headers } — destructure .body, or Array.isArray() is
  // always false and this resolver silently returns null forever (caught by review).
  const { body } = await api(`/repos/${owner}/${repo}/commits/${sha}/pulls`, {
    allowStatus: [200, 404, 422],
  });
  const open = (Array.isArray(body) ? body : []).filter((p) => p && p.state === 'open');
  if (open.length === 1) return open[0].number;
  return null;
}

export async function buildVerdict(n, { policy = loadPolicy(), now = new Date().toISOString() } = {}) {
  const pr = await getPr(n);
  const [checks, comments, fileInfo] = await Promise.all([getCheckRuns(pr.head.sha), getComments(n), getFiles(n)]);
  const files = fileInfo.files;

  // BASE CURRENCY (policy.require_current_base): fetch where main IS right now,
  // or fail the run loudly. A silent skip here would re-open the documented
  // strict:false gap this gate step exists to close — evaluate() cannot fetch
  // (it is pure by design), so THIS caller owns the fetch-or-throw. Both reads
  // throw on any non-2xx/missing shape (gh.mjs), which exits the run 2.
  let base = null;
  if (policy.require_current_base === true) {
    const mainHead = await getMainHeadSha(policy.default_branch);
    const cmp = await getCompare(mainHead, pr.head.sha);
    base = {
      main_head: mainHead,
      merge_base: cmp.merge_base_sha,
      behind_by: cmp.behind_by,
      status: cmp.status,
    };
  }

  // A list whose completeness could NOT be proven must block even when the PR
  // object carries no changed_files count: feed a count one above the entries so
  // evaluate()'s own changed_files_truncated guard fires.
  const gateDeclaredCount =
    typeof fileInfo.declaredCount === 'number'
      ? fileInfo.declaredCount
      : fileInfo.complete === false
        ? fileInfo.files.length + 1
        : fileInfo.declaredCount;

  const result = evaluate({
    pr: { ...pr, changed_files: gateDeclaredCount },
    checks,
    comments,
    files,
    policy,
    now,
    mainHead: base ? base.main_head : null,
    mergeBase: base ? base.merge_base : null,
    behindBy: base ? base.behind_by : null,
    // FAIL-CLOSED wiring (2026-11-24, todo 4ccb3354): the security-sensitive
    // guard in evaluate() must see the LIVE prerequisite state, not a guess —
    // the default in evaluate() is false (unconfigured), so a caller that
    // forgets this line fails CLOSED, never open.
    hasMergeToken: Boolean(mergeToken()),
    filesMeta: { source: fileInfo.source || null, complete: fileInfo.complete !== false, reason: fileInfo.reason || null },
  });
  return { pr, checks, comments, files, base, result };
}

export const REPORT_CHECK_NAME = 'maintainer · verdict report';

/**
 * GitHub Commit Status `description` is capped at 140 characters. Collapse
 * whitespace/newlines and truncate cleanly so a long reason list never 422s.
 */
export function statusDescription(text, max = 140) {
  const flat = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(flat);
  if (chars.length <= max) return flat;
  return `${chars.slice(0, max - 1).join('')}…`;
}

function reportCheckName(policy) {
  const configured = policy && typeof policy.report_check_name === 'string' && policy.report_check_name.trim();
  return configured || REPORT_CHECK_NAME;
}

function detailsUrlFor(owner, repo) {
  return process.env.GATE_DETAILS_URL || `https://github.com/${owner}/${repo}/actions`;
}

export async function publishCheck(pr, result, policy) {
  const { owner, repo } = repoRef();
  const name = policy.self_check_name;
  // A LEGACY pull request is never mutated by this pipeline — including its
  // status checks and check runs. This guard is here, not only on the label /
  // auto-merge paths, because publishCheck is called UNCONDITIONALLY before
  // those: without it the pipeline stamps an attestation verdict onto legacy
  // PRs on every gate event, breaking the "never mutated" promise in docs §6.
  if (!mayMutate(result)) {
    return { published: false, skipped: 'legacy_pr' };
  }
  const detailsUrl = detailsUrlFor(owner, repo);
  const title =
    result.decision === 'pass'
      ? `PASS — ${pr.head.sha.slice(0, 8)}`
      : `BLOCK — ${result.reasons.length} reason(s)`;

  // SUITE-INDEPENDENT COMMIT STATUS (2026-11-24, PR #154/#156 405 root fix).
  //
  // GitHub's Checks API (`POST /repos/{o}/{r}/check-runs`) has no
  // `check_suite_id` parameter (community discussion #24616) and always places
  // API-created check runs in the EARLIEST `github-actions` check suite for
  // `head_sha`. Whenever `Maintainer · exact-head gate` creates the earliest
  // suite and ANY later `pull_request_target` event (`reopened` on PR #154,
  // `edited` on PR #156) opens a newer suite for the same workflow, GitHub
  // supersedes the earliest suite and branch protection permanently returns:
  //   405 `Required status check "maintainer · exact-head attestation" is expected.`
  // even after PR #157 switched publishCheck from PATCH to fresh POST.
  //
  // Commit Statuses (`POST /repos/{o}/{r}/statuses/{sha}`) are keyed directly
  // on `(head_sha, context)` — NOT on check suites — so every evaluation cycle
  // unconditionally replaces the previous verdict for `policy.self_check_name`
  // and can NEVER be shadowed by later workflow runs, PR edits, or reopens.
  const statusBody = {
    state: result.decision === 'pass' ? 'success' : 'failure',
    context: name,
    description: statusDescription(
      result.decision === 'pass'
        ? `PASS — ${pr.head.sha.slice(0, 8)}`
        : `BLOCK — ${result.reasons.length} reason(s): ${(result.reasons || []).join(', ')}`,
    ),
    target_url: detailsUrl,
  };

  let createdStatus;
  try {
    ({ body: createdStatus } = await api(`/repos/${owner}/${repo}/statuses/${pr.head.sha}`, {
      method: 'POST',
      body: statusBody,
    }));
  } catch (err) {
    const message = String((err && err.message) || err);
    const needsPerm = /401|403/.test(message) || /GitHub App|Resource not accessible/i.test(message);
    return {
      published: false,
      reason: needsPerm ? 'token_cannot_create_check_runs' : 'publish_failed',
      detail: message.slice(0, 400),
      note: needsPerm
        ? 'token lacks permission to publish the verdict status (requires statuses: write in Actions, or a token with commit-status write). The evaluation above is still valid.'
        : undefined,
    };
  }

  // Best-effort rich markdown report in a NON-COLLIDING Check Run (`maintainer ·
  // verdict report`). Never uses `policy.self_check_name` (so no shadowed check
  // run can ever collide with the required context) and uses `neutral` rather
  // than `failure` on BLOCK (the Commit Status above enforces the block; a
  // non-required `failure` check run would pin mergeStateStatus at UNSTABLE).
  let reportCheckId = null;
  const rName = reportCheckName(policy);
  if (rName !== name) {
    try {
      const { body: createdReport } = await api(`/repos/${owner}/${repo}/check-runs`, {
        method: 'POST',
        body: {
          name: rName,
          head_sha: pr.head.sha,
          status: 'completed',
          conclusion: result.decision === 'pass' ? 'success' : 'neutral',
          output: {
            title,
            summary: summarise(result).slice(0, 60000),
          },
          details_url: detailsUrl,
        },
      });
      reportCheckId = (createdReport && createdReport.id) || null;
    } catch {
      // Best-effort: the authoritative Commit Status was already delivered, and
      // the full markdown verdict is also written to $GITHUB_STEP_SUMMARY.
      reportCheckId = null;
    }
  }

  return {
    published: true,
    id: createdStatus.id,
    status_id: createdStatus.id,
    context: name,
    check_run_id: reportCheckId,
    transport: 'commit_status',
  };
}

async function reconcileLabels(pr, result, policy) {
  const { owner, repo } = repoRef();
  // A LEGACY pull request is never mutated by this pipeline — not even labelled.
  // Those PRs were open before the gate existed and their own wave rule governs
  // them; adding a label would be an uninvited write to someone else's item.
  if (!mayMutate(result)) return { skipped: 'legacy_pr' };
  const labels = (pr.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
  const want = result.eligible_for_auto_merge ? policy.auto_merge_label : policy.blocked_label;
  const other = result.eligible_for_auto_merge ? policy.blocked_label : policy.auto_merge_label;
  if (labels.includes(other)) {
    await api(`/repos/${owner}/${repo}/issues/${pr.number}/labels/${encodeURIComponent(other)}`, {
      method: 'DELETE',
      allowStatus: [404],
    });
  }
  if (!labels.includes(want)) {
    await api(`/repos/${owner}/${repo}/issues/${pr.number}/labels`, { method: 'POST', body: { labels: [want] } });
  }
}

/**
 * Disarm a previously-enabled native auto-merge.
 *
 * WHY THIS EXISTS. GitHub's native auto-merge is a standing instruction to the
 * merge queue: once armed, it merges the branch as soon as the REQUIRED checks go
 * green — it does not re-consult this gate. The attestation check has been a
 * REQUIRED context on `main` since 2026-11-20 (see docs/AUTONOMOUS_MAINTAINER.md
 * §6), so a blocked head can no longer fire an armed auto-merge through the
 * checks alone — but the disarm stays as defence-in-depth: the required-context
 * list is one repo-settings change away from being narrowed, and native
 * auto-merge never re-consults the gate on its own. Every non-pass verdict must
 * therefore actively DISARM, not merely decline to arm.
 */
/** Read the PR's live auto-merge state. Used to CONFIRM a disarm actually happened. */
async function readAutoMergeArmed(prNumber) {
  const { owner, repo } = repoRef();
  const query =
    'query($owner:String!,$repo:String!,$n:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$n){autoMergeRequest{enabledAt}}}}';
  // A transport/auth/rate-limit failure must not escape as a throw: the contract below is
  // "unconfirmable -> failed:true", so wrap it and report the state as unknown.
  try {
    const { status, body } = await api('/graphql', {
      method: 'POST',
      body: { query, variables: { owner, repo, n: prNumber } },
    });
    if (body && body.errors) return { ok: false, reason: body.errors.map((e) => e.message).join('; '), status };
    const pr = body && body.data && body.data.repository && body.data.repository.pullRequest;
    if (!pr) return { ok: false, reason: 'unexpected GraphQL response shape', status };
    return { ok: true, armed: Boolean(pr.autoMergeRequest), status };
  } catch (err) {
    return { ok: false, reason: `read failed: ${err && err.message}` };
  }
}

async function disableAutoMerge(pr) {
  const query = `mutation($id:ID!){disablePullRequestAutoMerge(input:{pullRequestId:$id}){pullRequest{number autoMergeRequest{enabledAt}}}}`;
  let status;
  let body;
  try {
    ({ status, body } = await api('/graphql', {
      method: 'POST',
      body: { query, variables: { id: pr.node_id } },
      allowStatus: [200, 400, 422],
    }));
  } catch (err) {
    // Transport failure: confirm the live state rather than assuming either way.
    const now = await readAutoMergeArmed(pr.number);
    return {
      enabled: now.ok ? now.armed : null,
      disarmed: false,
      failed: true,
      reason: `disarm call failed (${err && err.message}); state ${now.ok ? (now.armed ? 'still ARMED' : 'not armed') : 'unconfirmed'}`,
    };
  }
  const errs = (body && body.errors) || null;

  // A GraphQL error here is usually "auto-merge is not enabled" — the desired end state.
  // But NOT every error means that: bad credentials, rate limiting or a 5xx would leave a
  // previously-armed auto-merge ARMED. Since 2026-11-20 the attestation check is a
  // REQUIRED branch-protection context on `main`, so an armed auto-merge can no longer
  // merge a blocked head on the four ci.yml checks alone (docs/AUTONOMOUS_MAINTAINER.md
  // §6) — but this ACTIVE disarm remains the defence-in-depth for the day that
  // required-context list is narrowed again, and the armed state must be reported
  // accurately either way. So an error is never assumed benign: re-read the live state
  // and report what it ACTUALLY is.
  if (errs) {
    const now = await readAutoMergeArmed(pr.number);
    if (now.ok) {
      return now.armed
        ? { enabled: true, disarmed: false, failed: true, reason: errs.map((e) => e.message).join('; ') }
        : { enabled: false, disarmed: true, already: true, reason: errs.map((e) => e.message).join('; ') };
    }
    return { enabled: null, disarmed: false, failed: true, reason: `disarm failed and state unconfirmed: ${now.reason}` };
  }
  if (status !== 200) return { enabled: null, disarmed: false, failed: true, status };

  // Success must be CONFIRMED from the mutation's own payload, not inferred from a 200:
  // the returned autoMergeRequest is null when the disarm took effect.
  const prPayload = body && body.data && body.data.disablePullRequestAutoMerge && body.data.disablePullRequestAutoMerge.pullRequest;
  if (!prPayload) {
    // 0bae72e6 review finding 7: a payload-less 200 is NOT a confirmed disarm.
    // The rule this block enforces — success must be CONFIRMED from the
    // mutation's own payload, not inferred from a 200 — must hold for the
    // missing-payload shape too: the pass-side quiet path of the native-refusal
    // fix leans on this confirmation, and an unconfirmed disarm reported quiet
    // is a surviving arm reported safe.
    return {
      enabled: null,
      disarmed: false,
      failed: true,
      reason: 'disarm mutation returned no payload — state unconfirmed',
      status,
    };
  }
  if (prPayload.autoMergeRequest) {
    return { enabled: true, disarmed: false, failed: true, status, reason: 'mutation returned but autoMergeRequest still set' };
  }
  return { enabled: false, disarmed: true, status };
}

// confirmArm — the enablePullRequestAutoMerge confirmation helper — was REMOVED by
// ticket d25b3e87: the gate no longer arms native auto-merge on any class, so there
// is no arm outcome left to confirm. Its run-874/run-870 history (an arm that
// succeeded despite GraphQL errors; an arm refused "in clean status" once every
// required check was already green) is what proved the arm's deferred-merge value
// was nil — the observation the universal refusal now stands on. disableAutoMerge
// keeps its own payload/live-state confirmation; that path is still live.

export async function enableAutoMerge(pr, result, policy) {
  // Every write path consults mayMutate() first: a LEGACY pull request predates the gate
  // and its own wave rule governs it, so the pipeline must not write to it at all — not
  // even to disarm an auto-merge a human armed (which would touch PRs 13/15-20).
  if (!mayMutate(result)) return { skipped: 'legacy_pr' };
  // The decision lives in gate.mjs (autoMergeAction) so it is unit-tested; this function
  // only carries it out. 'disable' is an ACTIVE disarm, not a no-op — see autoMergeAction.
  const action = autoMergeAction(result);
  if (action === 'skip') return { skipped: 'legacy_pr' };
  if (action === 'disable') return disableAutoMerge(pr);
  // WHICH token may merge this pull request (ticket 8eb3b4c7). A workflow-file PR
  // can never be merged by the run's GITHUB_TOKEN — GitHub refuses App installation
  // tokens for workflow-file merges ("…without `workflows` permission", observed
  // verbatim on gate run 44868773028 / PR #145) — so the sha-pinned PUT runs with
  // the arm-only MAINTAINER_MERGE_TOKEN when that secret is configured; without that
  // secret those PRs get a PASS annotated on the check run
  // (`merge-arm: workflow_files_no_merge_token`) and an owner merge lands them.
  // Ordinary PRs keep the restricted run token everywhere — least privilege.
  const plan = mergeTokenPlan(result, { hasMergeToken: Boolean(mergeToken()) });
  // Ticket d25b3e87: native auto-merge is REFUSED on EVERY class. The workflow-file
  // class has been refused since ticket 0bae72e6; this extends the refusal to the
  // ordinary class, where the gate itself was the one arming it (PR #147: armed by
  // gate run 874, bot-landed, zero post-merge runs — docs §9). A bot-landed
  // auto-merge fires neither a push event (GitHub suppresses them for App-authored
  // commits) nor the gate's own dispatch, so it lands with NO post-merge
  // verification; at a PASS every required check is green by definition, so the
  // arm's deferred-merge value is nil, and the synchronous sha-pinned PUT — which
  // main() follows with a maintainer-postmerge dispatch on the merge sha — is the
  // deterministic path. A standing auto-merge — armed by an earlier revision of
  // this gate (exactly the transition this change creates), a bot, or any other
  // writer — bot-lands the merge the same way, so the live state is read and
  // whatever is armed is actively DISARMED before the PUT; jobExitCode keeps the
  // run RED when a surviving arm cannot be ruled out and the PUT did not land the
  // PR, nativeAutoMergeAnnotation puts the explanation on the check run, and an
  // unconfirmed refusal BLOCKS via the required check. The `auto_merge_enabled`
  // trigger re-evaluates an arm placed while the gate is idle.
  const standing = await readAutoMergeArmed(pr.number);
  let disarm = null;
  if (!standing.ok) {
    disarm = {
      enabled: null,
      disarmed: false,
      failed: true,
      reason: `auto-merge state unreadable: ${standing.reason}`,
    };
  } else if (standing.armed) {
    disarm = await disableAutoMerge(pr);
  }
  const fallback = await mergeAtHead(pr, result, policy, { plan });
  return {
    enabled: false,
    skipped_arm: plan.klass === 'workflow_files' ? 'workflow_files_class' : 'ordinary_class',
    native_auto_merge: 'refused',
    was_armed: standing.ok ? standing.armed : null,
    disarm,
    plan,
    fallback_merge: fallback,
  };
}

async function mergeAtHead(pr, result, policy, { plan } = {}) {
  const { owner, repo } = repoRef();
  // Same rule as every other write path: a LEGACY pull request is never mutated by this
  // pipeline, and merging is the most destructive write of all.
  if (!mayMutate(result)) return { merged: false, skipped: 'legacy_pr' };
  if (!result.eligible_for_auto_merge) return { merged: false, reason: 'gate_blocked' };
  // Arm-only token routing (ticket 8eb3b4c7): the plan decides which token this PUT
  // carries. workflow_files + a configured secret => the MAINTAINER_MERGE_TOKEN (the
  // run's App token is refused for workflow-file merges); everything else => the
  // restricted GITHUB_TOKEN, exactly as before this change.
  const resolved = plan || mergeTokenPlan(result, { hasMergeToken: Boolean(mergeToken()) });
  const useMergeToken = resolved.put === 'merge_token';
  // `sha` makes GitHub refuse the merge if the head moved since we evaluated it.
  // 403 joins the allowed statuses ONLY to be classified below: the workflow-file
  // class is EXPECTED to answer it (ticket 8eb3b4c7), and every OTHER 403 re-throws —
  // the pre-8eb3b4c7 loud handling, preserved for shapes this gate does not know.
  const { status, body } = await api(`/repos/${owner}/${repo}/pulls/${pr.number}/merge`, {
    method: 'PUT',
    body: {
      sha: pr.head.sha,
      merge_method: policy.merge_method || 'squash',
      commit_title: `${pr.title} (#${pr.number})`,
    },
    allowStatus: [200, 405, 409, 422, 403],
    authToken: useMergeToken ? mergeToken() : undefined,
  });
  const classification = classifyMergeFailure(status, body && body.message, {
    workflowFiles: resolved.files,
    hasMergeToken: useMergeToken,
  });
  if (status === 403 && !classification) {
    // Unknown 403: fail the run loudly (exit 2 via main()'s catch), never a quiet
    // merged:false — the same behaviour this path had before ticket 8eb3b4c7.
    throw new Error(
      `PUT /repos/${owner}/${repo}/pulls/${pr.number}/merge -> 403: ${String((body && body.message) || '').slice(0, 400)}`,
    );
  }
  return {
    merged: Boolean(body && body.merged),
    status,
    message: body && body.message,
    // The merge commit GitHub created (present on the 200 answer) — the gate
    // dispatches post-merge verification pinned to THIS sha (dispatchPostmerge).
    merge_sha: (body && body.sha) || null,
    classification,
    workflow_class: resolved.klass === 'workflow_files',
    merge_token_used: useMergeToken,
  };
}

/**
 * Append the merge-arm annotation to the verdict check run's summary (ticket 8eb3b4c7).
 *
 * The verdict and its check run are already published when the merge arm runs, so a
 * workflow-file PR the gate cannot merge must carry its explanation ON the check run
 * itself — a green check next to a failed job log was exactly the indistinguishable
 * shape the ticket reported. Best-effort by design: a failed PATCH is reported in
 * the run's stdout evidence and never fails the run (the verdict was delivered).
 */
export async function annotateCheck(checkRunId, pr, result, annotationText, policy) {
  const { owner, repo } = repoRef();
  // A LEGACY pull request is never mutated by this pipeline — not even by an
  // annotation on a check run the gate never published for it.
  if (!mayMutate(result)) return { published: false, reason: 'legacy_pr' };
  if (!checkRunId || !checkRunId.published || !checkRunId.id) {
    return { published: false, reason: 'check_not_published' };
  }
  const title =
    result.decision === 'pass' ? `PASS — ${pr.head.sha.slice(0, 8)}` : `BLOCK — ${result.reasons.length} reason(s)`;

  if (checkRunId.transport === 'commit_status') {
    const context = (policy && policy.self_check_name) || checkRunId.context;
    if (!context) {
      return { published: false, reason: 'missing_status_context' };
    }
    const markerMatch = String(annotationText || '').match(/merge-arm:\s*([a-z0-9_]+)/i);
    const desc = statusDescription(
      markerMatch ? `${title} (${markerMatch[0]})` : `${title} — annotated`,
    );
    const detailsUrl = detailsUrlFor(owner, repo);
    let statusId = checkRunId.status_id || checkRunId.id;
    let statusUpdated = false;
    let statusError = null;
    try {
      const { body: st } = await api(`/repos/${owner}/${repo}/statuses/${pr.head.sha}`, {
        method: 'POST',
        body: {
          state: result.decision === 'pass' ? 'success' : 'failure',
          context,
          description: desc,
          target_url: detailsUrl,
        },
      });
      if (st && st.id) statusId = st.id;
      statusUpdated = true;
    } catch (err) {
      statusError = String((err && err.message) || err).slice(0, 400);
    }
    let reportUpdated = false;
    if (checkRunId.check_run_id) {
      try {
        await api(`/repos/${owner}/${repo}/check-runs/${checkRunId.check_run_id}`, {
          method: 'PATCH',
          body: {
            output: {
              title,
              summary: `${summarise(result)}\n\n${annotationText}`.slice(0, 60000),
            },
          },
        });
        reportUpdated = true;
      } catch {
        reportUpdated = false;
      }
    }
    if (!statusUpdated) {
      return {
        published: false,
        reason: 'annotation_patch_failed',
        detail: statusError || 'commit status update failed',
        report_updated: reportUpdated,
      };
    }
    return {
      published: true,
      id: statusId,
      check_run_id: checkRunId.check_run_id || null,
      report_updated: reportUpdated,
    };
  }

  try {
    await api(`/repos/${owner}/${repo}/check-runs/${checkRunId.id}`, {
      method: 'PATCH',
      body: {
        output: {
          title,
          summary: `${summarise(result)}\n\n${annotationText}`.slice(0, 60000),
        },
      },
    });
    return { published: true, id: checkRunId.id };
  } catch (err) {
    return {
      published: false,
      reason: 'annotation_patch_failed',
      detail: String((err && err.message) || err).slice(0, 400),
    };
  }
}

/**
 * Republish the verdict status/check as a FAILURE (ticket 0bae72e6, review finding 1).
 *
 * WHY THIS EXISTS. The `evaluate` JOB check is not a required branch-protection
 * context — and on workflow_run re-triggers its job check lands on the
 * default-branch sha, not the PR head — so a red job exit cannot stop an armed
 * native auto-merge: GitHub merges once every REQUIRED context is green, and
 * this gate's own attestation context is the required one. While a native-path
 * refusal cannot be confirmed and the sha-pinned PUT did not land the pull
 * request, the required context must therefore be RED — that is the only thing
 * that blocks the bot-landed merge. With Commit Status publication, POSTing a
 * fresh `state: 'failure'` status unconditionally supersedes the PASS on
 * `pr.head.sha` (immune to check-suite shadowing), and the next run that
 * confirms no arm stands posts `state: 'success'`. Best-effort by the same rule
 * as annotateCheck: the verdict was already delivered when this runs, so a
 * failed write is REPORTED, never thrown (the job exit code stays red regardless).
 */
export async function failVerdictCheck(checkRunId, pr, result, annotationText, policy) {
  const { owner, repo } = repoRef();
  // A LEGACY pull request is never mutated by this pipeline — including the
  // verdict check run the gate published (or skipped) for it.
  if (!mayMutate(result)) return { failed: false, reason: 'legacy_pr' };
  if (!checkRunId || checkRunId.published !== true || !checkRunId.id) {
    return { failed: false, reason: 'check_not_published' };
  }
  const failTitle = `PASS withheld — native auto-merge refusal unconfirmed (${pr.head.sha.slice(0, 8)})`;

  if (checkRunId.transport === 'commit_status') {
    const context = (policy && policy.self_check_name) || checkRunId.context;
    if (!context) {
      return { failed: false, reason: 'missing_status_context' };
    }
    const detailsUrl = detailsUrlFor(owner, repo);
    try {
      const { body } = await api(`/repos/${owner}/${repo}/statuses/${pr.head.sha}`, {
        method: 'POST',
        body: {
          state: 'failure',
          context,
          description: statusDescription(failTitle),
          target_url: detailsUrl,
        },
      });
      if (checkRunId.check_run_id) {
        try {
          await api(`/repos/${owner}/${repo}/check-runs/${checkRunId.check_run_id}`, {
            method: 'PATCH',
            body: {
              status: 'completed',
              conclusion: 'neutral',
              output: {
                title: failTitle,
                summary: `${summarise(result)}\n\n${annotationText}`.slice(0, 60000),
              },
            },
          });
        } catch {
          // Best-effort report check update; the required Commit Status is already failure.
        }
      }
      return { failed: true, id: body.id, transport: 'commit_status' };
    } catch (err) {
      return {
        failed: false,
        reason: 'verdict_check_failure_patch_failed',
        detail: String((err && err.message) || err).slice(0, 400),
        note: 'the job exit code stays red; the required check could not be republished as a failure — the standing arm must be removed manually before merging.',
      };
    }
  }

  try {
    const { body } = await api(`/repos/${owner}/${repo}/check-runs/${checkRunId.id}`, {
      method: 'PATCH',
      body: {
        status: 'completed',
        conclusion: 'failure',
        output: {
          title: failTitle,
          summary: `${summarise(result)}\n\n${annotationText}`.slice(0, 60000),
        },
      },
    });
    return { failed: true, id: body.id };
  } catch (err) {
    return {
      failed: false,
      reason: 'verdict_check_failure_patch_failed',
      detail: String((err && err.message) || err).slice(0, 400),
      note: 'the job exit code stays red; the required check could not be republished as a failure — the standing arm must be removed manually before merging.',
    };
  }
}

/**
 * Dispatch the post-merge verification workflow for a merge the GATE itself landed
 * (MG-2, 8eb3b4c7 follow-up).
 *
 * WHY THIS EXISTS (observed live, 2026-11-21): a merge commit authored by the run's
 * GITHUB_TOKEN (an App installation identity) fires NO push events — GitHub
 * suppresses them for App-authored commits. PR #149's gate-landed merge commit
 * 8fe6a263 carries ZERO push-triggered suites, and PR #147's native-auto-merge
 * commit (same day, same class — also bot-landed) carried zero `ci.yml` runs
 * and zero post-merge runs; the nine check runs on that sha were the gate's own
 * evaluate runs, not push-triggered suites (adversarial review of PR #150,
 * 2026-11-21). `maintainer-postmerge.yml` triggers on `push: [main]`, so a
 * gate-landed merge would otherwise run NO post-merge verification at all. The
 * gate closes that gap itself: workflow_dispatch, pinned to the exact merge sha
 * and carrying the ATTESTED PR head — the App-token merge commit has no check
 * runs of its own, so the verification falls back to the head's (postmerge.mjs).
 *
 * Best-effort by design — the merge already landed and the verdict was delivered,
 * so a refused dispatch is REPORTED in the run's evidence, never a failed run.
 */
export async function dispatchPostmerge(mergeSha, pr, result, policy) {
  // Same rule as every other write path: a LEGACY pull request is never mutated by
  // this pipeline — and dispatching verification for a PR it must not touch is a
  // write in its own right (the workflow posts a summary and an artifact).
  if (!mayMutate(result)) return { dispatched: false, reason: 'legacy_pr' };
  if (!mergeSha) return { dispatched: false, reason: 'no_merge_sha' };
  try {
    // repoRef() INSIDE the try (adversarial review of PR #150): the merge already
    // landed and the verdict was delivered, so even a bad environment must be
    // REPORTED here, never thrown.
    const { owner, repo } = repoRef();
    const { status } = await api(`/repos/${owner}/${repo}/actions/workflows/maintainer-postmerge.yml/dispatches`, {
      method: 'POST',
      body: {
        ref: (policy && policy.default_branch) || 'main',
        // `sha` pins the verification to the exact merge commit; `head` is the
        // ATTESTED PR head. The App-token merge commit carries no check runs of
        // its own (no push events), so postmerge verifies the required checks on
        // the head when tree(merge) === tree(head) — the squash of a head that
        // is current with base (see postmerge.mjs).
        inputs: { sha: mergeSha, head: pr.head.sha },
      },
    });
    // 204 is GitHub's workflow_dispatch answer; 200 is tolerated so a future API
    // change reads as the success it is, not a phantom refusal.
    return {
      dispatched: status === 204 || status === 200,
      status,
      workflow: 'maintainer-postmerge.yml',
      sha: mergeSha,
      head: pr.head.sha,
    };
  } catch (err) {
    return {
      dispatched: false,
      reason: 'dispatch_failed',
      detail: String((err && err.message) || err).slice(0, 400),
      sha: mergeSha,
    };
  }
}

/**
 * Dispatch the public CI gate (`ci.yml`) for a merge the GATE itself landed.
 *
 * WHY THIS EXISTS (observed live, 2026-12-21): the SAME GITHUB_TOKEN-authored
 * merge commit that fires no push events also carries ZERO `ci.yml` check runs
 * — the required CI contexts (`policy.required_checks`) exist only on the PR
 * head, never on the merged main commit. The OSS patch-release publisher's
 * gate requires those contexts on main HEAD before it may tag a release, so a
 * gate-landed merge could never be released without a human dispatching CI by
 * hand (main HEAD `c225fdec` carried the postmerge `verify` run and zero
 * `ci.yml` check runs). `ci.yml` declares `workflow_dispatch:` and a dispatch
 * is exempt from the App-token push suppression: the gate sends it itself, on
 * the default branch immediately after the sha-pinned PUT (main HEAD IS the
 * merge commit at that instant), so the workflow run's `head_sha` — and every
 * check run it publishes — lands on the merged commit.
 *
 * The dispatch carries the restricted run token (never the merge token) and
 * needs only `actions: write`, which the workflow already grants for the
 * post-merge dispatch. Best-effort by design — the merge already landed and
 * the verdict was delivered, so a refused dispatch is REPORTED in the run's
 * evidence, never a failed run.
 */
export async function dispatchCI(mergeSha, result, policy) {
  // Same rule as every other write path: a LEGACY pull request is never mutated
  // by this pipeline — and dispatching CI for a PR it must not touch is a write
  // in its own right (the run publishes check runs).
  if (!mayMutate(result)) return { dispatched: false, reason: 'legacy_pr' };
  if (!mergeSha) return { dispatched: false, reason: 'no_merge_sha' };
  try {
    // repoRef() INSIDE the try: the merge already landed and the verdict was
    // delivered, so even a bad environment must be REPORTED here, never thrown.
    const { owner, repo } = repoRef();
    const ref = (policy && policy.default_branch) || 'main';
    // workflow_dispatch takes a branch/tag ref (not a sha); the branch head IS
    // the merge commit at this instant, and the run records that head_sha.
    const { status } = await api(`/repos/${owner}/${repo}/actions/workflows/ci.yml/dispatches`, {
      method: 'POST',
      body: { ref },
    });
    // 204 is GitHub's workflow_dispatch answer; 200 is tolerated so a future API
    // change reads as the success it is, not a phantom refusal.
    return {
      dispatched: status === 204 || status === 200,
      status,
      workflow: 'ci.yml',
      ref,
      sha: mergeSha,
    };
  } catch (err) {
    return {
      dispatched: false,
      reason: 'dispatch_failed',
      detail: String((err && err.message) || err).slice(0, 400),
      sha: mergeSha,
    };
  }
}

async function main() {
  const args = process.argv.slice(2);
  const policy = loadPolicy();
  // resolvePrNumber (not prNumberFromEnv) so the workflow_run re-trigger — which carries
  // no pull_request object — can still find the PR it must gate.
  const n = await resolvePrNumber();
  if (!n) {
    // NOTE: GATE_HEAD_SHA can never be set here. With the override set,
    // resolvePrNumber() skips the default-branch guard, runs the sha->PR lookup and
    // THROWS its own "could not resolve a pull request" error on a miss — so this
    // block is reached only on the no-override default-branch path (pinned by
    // .github/maintainer/gate-run.test.mjs). An earlier `if (GATE_HEAD_SHA) throw`
    // here was unreachable dead code and was removed.
    // A CI completion for the default branch: not a pull-request event, so there is
    // nothing to gate. Report it and exit 0 — a main push must never paint a red gate
    // run, and must never touch an open PR's check run or auto-merge.
    console.log(JSON.stringify({ skipped: 'not_a_pull_request_event', reason: 'default-branch CI completion' }, null, 2));
    process.exit(0);
  }
  const { pr, result } = await buildVerdict(n, { policy });

  const evidence = {
    pr: n,
    head_sha: pr.head.sha,
    base_sha: pr.base && pr.base.sha,
    decision: result.decision,
    reasons: result.reasons,
    notes: result.notes,
    eligible_for_auto_merge: result.eligible_for_auto_merge,
    evidence: result.evidence,
  };

  if (args.includes('--json')) {
    console.log(JSON.stringify(evidence, null, 2));
    process.exit(result.decision === 'pass' ? 0 : 1);
  }

  const checkId = await publishCheck(pr, result, policy);
  evidence.check_run_id = checkId;
  await reconcileLabels(pr, result, policy);

  if (args.includes('--enable-auto-merge')) {
    evidence.auto_merge = await enableAutoMerge(pr, result, policy);
  }
  if (args.includes('--merge')) {
    evidence.merge = await mergeAtHead(pr, result, policy);
  }

  // The merge arm runs AFTER the verdict was published; a workflow-file PR the gate
  // could not merge carries its explanation on the check run itself (ticket
  // 8eb3b4c7), and a native auto-merge the gate REFUSED and disarmed on that class
  // carries its own distinct marker (ticket 0bae72e6). Both annotate THIS cycle's
  // verdict check run (the fresh run publishCheck just returned), best-effort, in
  // one PATCH — an in-cycle update of the cycle's own run, never a cross-cycle
  // rewrite.
  const mergeOutcome = evidence.merge || (evidence.auto_merge && evidence.auto_merge.fallback_merge) || null;
  const mergeAnnotation = mergeArmAnnotation(mergeOutcome);
  const nativeAnnotation = nativeAutoMergeAnnotation(evidence.auto_merge);
  const annotation = [mergeAnnotation, nativeAnnotation].filter(Boolean).join('\n\n');
  if (annotation) {
    evidence.merge_arm_annotation = await annotateCheck(checkId, pr, result, annotation, policy);
  }

  // Review finding 1 (adversarial review of this PR, ticket 0bae72e6): an
  // unconfirmed native-path refusal must BLOCK, not just alarm. The evaluate
  // JOB check is not a required context — and on workflow_run re-triggers it
  // lands on the default-branch sha, not the PR head — so a red exit alone
  // cannot stop an armed auto-merge: GitHub merges once every REQUIRED context
  // is green, and this gate's attestation context is the required one. Republish
  // it as a failure while a surviving arm cannot be ruled out and the PUT did
  // not land the PR; publishCheck POSTs a suite-independent Commit Status per
  // cycle, so the next run that confirms no arm stands republishes the PASS.
  if (nativeRefusalBlocksMerge(evidence.auto_merge, mergeOutcome)) {
    evidence.verdict_check_failure = await failVerdictCheck(
      checkId,
      pr,
      result,
      annotation || 'unconfirmed native auto-merge refusal (ticket 0bae72e6)',
      policy,
    );
  }

  // Write the full human-readable verdict to $GITHUB_STEP_SUMMARY (best-effort)
  // so clicking "Details" on the Commit Status opens the full breakdown.
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      const md = annotation ? `${summarise(result)}\n\n${annotation}\n` : `${summarise(result)}\n`;
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`, 'utf8');
    } catch {
      // Best-effort step summary write.
    }
  }

  // MG-2: a merge the GATE landed fires no push events (GitHub suppresses them for
  // App-authored commits — PR #149's merge commit carried zero post-merge suites),
  // so the gate dispatches the post-merge verification itself, pinned to the merge
  // sha and carrying the attested PR head (the merge commit has no check runs).
  if (mergeOutcome && mergeOutcome.merged) {
    evidence.postmerge_dispatch = await dispatchPostmerge(mergeOutcome.merge_sha, pr, result, policy);
    // A GITHUB_TOKEN-authored merge fires no push events, so ci.yml never runs
    // on the merged commit either: dispatch it so the required CI contexts
    // exist on main HEAD (the release publisher's gate requires them there).
    evidence.ci_dispatch = await dispatchCI(mergeOutcome.merge_sha, result, policy);
  }

  console.log(JSON.stringify(evidence, null, 2));
  // The verdict was DELIVERED (check run published, or a documented skip): the job
  // itself is green. A non-zero exit here would paint a failing job check on the PR
  // head that nothing ever repaints (the workflow_run re-trigger's job check lands
  // on the default-branch sha), pinning every PR at UNSTABLE — the PR #48/#50
  // auto-merge refusal. The BLOCK is enforced by the attestation check run, the
  // maintainer:blocked label and the disarm, not by this exit code.
  process.exit(jobExitCode({ decision: result.decision, checkRunId: checkId, autoMerge: evidence.auto_merge, merge: evidence.merge }));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('gate-run failed:', err && err.message);
    process.exit(2);
  });
}