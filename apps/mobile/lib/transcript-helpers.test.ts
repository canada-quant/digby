import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendThinkingStep,
  classifyMachineRow,
  extractInterimLine,
  extractTextAndStepsFromParts,
  findActiveBackgroundTask,
  formatElapsedSec,
  formatToolProgressLabel,
  isHeartbeatStatus,
  isMinimalHiddenRow,
  minimalNoteSender,
  resolveLiveStatusDisplay,
  sameBackgroundTask,
  THINKING_STEPS_MAX,
} from './transcript-helpers';

describe('transcript-helpers', () => {
  it('detects minimal.hidden stubs and minimal message_from notes', () => {
    assert.equal(isMinimalHiddenRow({ minimal: { hidden: true } }), true);
    assert.equal(isMinimalHiddenRow({ minimal: { hidden: false } }), false);
    assert.equal(isMinimalHiddenRow(undefined), false);

    assert.equal(minimalNoteSender({ minimal: { note: 'message_from', label: 'Project Supervisor' } }), 'Project Supervisor');
    assert.equal(minimalNoteSender({ minimal: { note: 'message_from' } }), '');
    assert.equal(minimalNoteSender({ minimal: { hidden: true } }), null);
  });

  it('extracts text and deduplicated tool steps from structured coding parts', () => {
    const out = extractTextAndStepsFromParts([
      { type: 'tool_call', name: 'web_search', label: 'Searching weather' },
      { type: 'tool_call', name: 'web_search', label: 'Searching weather' },
      { type: 'tool_call', name: 'read_file' },
      { type: 'text', text: 'Part one' },
      { type: 'text', text: 'Part two' },
    ]);
    assert.equal(out.text, 'Part one\n\nPart two');
    assert.deepEqual(out.steps, ['Searching weather', 'Reading file…']);
  });

  it('classifies machine wake/relay rows while keeping owner-facing replies normal', () => {
    const wake = classifyMachineRow('user', '[MACHINE-TRIGGERED RUN — scheduled check]', { origin: 'schedule' });
    assert.equal(wake.isMachine, true);
    assert.equal(wake.summary, 'Scheduled run');

    const agentRelay = classifyMachineRow(
      'user',
      '[AGENT-SENT MESSAGE — from chat "Alpha Supervisor · idle" (abc12345)] hello',
      { origin: 'agent' }
    );
    assert.equal(agentRelay.isMachine, true);
    assert.equal(agentRelay.summary, 'Message from Alpha Supervisor');

    const digest = classifyMachineRow('assistant', 'Here is your morning digest.', {
      origin: 'schedule',
      kind: 'owner_digest',
    });
    assert.equal(digest.isMachine, false);

    const human = classifyMachineRow('user', 'Hey Digby, summarize today.', undefined);
    assert.equal(human.isMachine, false);
  });

  it('formats tool labels, background tasks, and elapsed seconds', () => {
    assert.equal(formatToolProgressLabel('bash'), 'Running command…');
    assert.equal(formatToolProgressLabel('custom_query_tool'), 'Custom query tool…');
    assert.equal(formatToolProgressLabel('bash', 'Running tests'), 'Running tests');

    assert.deepEqual(
      findActiveBackgroundTask([
        { metadata: { tasks: [{ id: 't1', title: 'Done task', status: 'completed' }] } },
        { metadata: { tasks: [{ id: 't2', title: 'Deep research', status: 'running' }] } },
      ]),
      { taskId: 't2', title: 'Deep research', status: 'running' }
    );
    assert.equal(
      findActiveBackgroundTask([{ metadata: { tasks: [{ id: 't1', title: 'Done', status: 'completed' }] } }]),
      null
    );

    assert.equal(formatElapsedSec(0), '');
    assert.equal(formatElapsedSec(14), '14s');
    assert.equal(formatElapsedSec(65), '1m 05s');
  });

  it('ignores stale running task cards behind a newer settled assistant reply', () => {
    assert.equal(
      findActiveBackgroundTask([
        { role: 'assistant', content: 'Started', metadata: { tasks: [{ id: 't1', title: 'Old task', status: 'running' }] } },
        { role: 'assistant', content: 'Here is the final completed answer.', metadata: {} },
      ]),
      null
    );

    assert.equal(
      findActiveBackgroundTask([
        { role: 'assistant', content: '', metadata: { tasks: [{ id: 't1', title: 'Old task', status: 'running' }] } },
        { role: 'assistant', content: '', metadata: { tasks: [{ id: 't2', title: 'Done', status: 'completed' }] } },
      ]),
      null
    );

    assert.equal(
      sameBackgroundTask(
        { taskId: 't1', title: 'Research', status: 'running' },
        { taskId: 't1', title: 'Research', status: 'running' }
      ),
      true
    );
    assert.equal(
      sameBackgroundTask(
        { taskId: 't1', title: 'Research', status: 'running' },
        { taskId: 't1', title: 'Research', status: 'completed' }
      ),
      false
    );
  });

  it('extracts readable status lines from interim_text buffers and guards non-string content', () => {
    assert.equal(extractInterimLine('Checking files...\n\n> Analyzing auth middleware now'), 'Analyzing auth middleware now');
    assert.equal(extractInterimLine('   '), '');
    assert.equal(classifyMachineRow('assistant', null, undefined).isMachine, false);
    assert.equal(classifyMachineRow('user', { bad: true }, undefined).isMachine, false);
  });

  it('filters heartbeat pulses, deduplicates/caps thinking steps, and resolves borderless status modes', () => {
    assert.equal(isHeartbeatStatus('Still digging — 1:32 so far…'), true);
    assert.equal(isHeartbeatStatus('Still checking — 0:45 so far'), true);
    assert.equal(isHeartbeatStatus('Searching the web…'), false);
    assert.equal(isHeartbeatStatus(undefined), false);

    let steps: string[] = [];
    for (let i = 1; i <= THINKING_STEPS_MAX + 4; i++) {
      steps = appendThinkingStep(steps, `Step ${i}`);
    }
    steps = appendThinkingStep(steps, 'Still working — 2:10 so far…');
    steps = appendThinkingStep(steps, `Step ${THINKING_STEPS_MAX + 4}`); // duplicate
    assert.equal(steps.length, THINKING_STEPS_MAX);
    assert.equal(steps[0], 'Step 5');
    assert.equal(steps[steps.length - 1], `Step ${THINKING_STEPS_MAX + 4}`);

    const labels = {
      thinking: 'Thinking',
      stopping: 'Stopping',
      waiting: 'Waiting for your reply',
      workingInBackground: 'Working in the background…',
    };

    // Pre-token thinking mode: shows primary label + latest active step (heartbeats ignored)
    const thinking = resolveLiveStatusDisplay({
      liveProgress: 'Still digging — 1:05 so far…',
      liveSteps: ['Searching the web…', 'Reading docs…'],
      awaitingAnswer: false,
      backgroundTaskTitle: null,
      stopping: false,
      hasLiveText: false,
      labels,
    });
    assert.equal(thinking.mode, 'thinking');
    assert.equal(thinking.primaryLabel, 'Thinking');
    assert.equal(thinking.detailLine, 'Reading docs…');
    assert.deepEqual(thinking.visibleSteps, ['Searching the web…', 'Reading docs…']);

    // Once tokens stream, switch to compact streaming mode and NEVER fall back to "Working in the background…"
    const streaming = resolveLiveStatusDisplay({
      liveProgress: undefined,
      liveSteps: ['Searching the web…'],
      awaitingAnswer: false,
      backgroundTaskTitle: null,
      stopping: false,
      hasLiveText: true,
      labels,
    });
    assert.equal(streaming.mode, 'streaming');
    assert.equal(streaming.primaryLabel, '');
    assert.equal(streaming.detailLine, null);

    // Stopping overrides primary label cleanly
    const stoppingState = resolveLiveStatusDisplay({
      liveProgress: 'Searching the web…',
      liveSteps: ['Searching the web…'],
      awaitingAnswer: false,
      backgroundTaskTitle: null,
      stopping: true,
      hasLiveText: false,
      labels,
    });
    assert.equal(stoppingState.primaryLabel, 'Stopping');
    assert.equal(stoppingState.detailLine, null);
  });

  it('classifies Wave B76 material-gate/report-up acks & coalesced agent batches while keeping finding_context visible', () => {
    const mgUser = classifyMachineRow(
      'user',
      '[MATERIAL GATE — 1 queued agent message(s) from b4a73b0f were progress; acked by the harness, no turn started]',
      undefined
    );
    assert.equal(mgUser.isMachine, true);
    assert.equal(mgUser.summary, 'Status update acknowledged');

    const mgAsst = classifyMachineRow(
      'assistant',
      '[MATERIAL GATE — acked; no material change since the last wake, no turn started]',
      { origin: 'material-gate-ack', kind: 'material_gate_ack' }
    );
    assert.equal(mgAsst.isMachine, true);

    const ruAsst = classifyMachineRow(
      'assistant',
      '[REPORT-UP ACKED — no ask, no state change; not answered]',
      { origin: 'report-up-ack', kind: 'report_up_ack' }
    );
    assert.equal(ruAsst.isMachine, true);

    const coalesced = classifyMachineRow(
      'user',
      '[2 agent messages arrived while this chat was busy — coalesced into ONE turn.]\n\nbody',
      undefined
    );
    assert.equal(coalesced.isMachine, true);
    assert.equal(coalesced.summary, 'Coalesced agent messages');

    const findingCard = classifyMachineRow(
      'assistant',
      '**Invoice follow-up**\n_Decision · Gmail_',
      { kind: 'finding_context', origin: 'machine' }
    );
    assert.equal(findingCard.isMachine, false);
  });

  it('classifies Wave B81 infra-actions verify-starve notices as collapsed infrastructure notices', () => {
    const stamped = classifyMachineRow(
      'assistant',
      '[VERIFY STARVE WATCH] 4 starved verify stages in the last hour.',
      { origin: 'infra-actions.service', kind: 'verify-starve-notice' }
    );
    assert.equal(stamped.isMachine, true);
    assert.equal(stamped.summary, 'Infrastructure notice');

    const stripped = classifyMachineRow(
      'assistant',
      '[VERIFY STARVE WATCH] 2 starved verify stages.',
      undefined
    );
    assert.equal(stripped.isMachine, true);
    assert.equal(stripped.summary, 'Infrastructure notice');
  });

  it('skips superseded text parts and reads singular metadata.task in findActiveBackgroundTask', () => {
    const extracted = extractTextAndStepsFromParts([
      { type: 'text', text: 'Cut partial draft', superseded: true },
      { type: 'text', text: 'Clean final answer.' },
    ]);
    assert.equal(extracted.text, 'Clean final answer.');

    assert.deepEqual(
      findActiveBackgroundTask([
        { role: 'assistant', content: 'Working on it.', metadata: { task: { taskId: 't-single', title: 'Finishing your task', status: 'running' } } },
      ]),
      { taskId: 't-single', title: 'Finishing your task', status: 'running' }
    );
    assert.equal(
      findActiveBackgroundTask([
        { role: 'assistant', content: 'Working on it.', metadata: { task: { taskId: 't-single', title: 'Finishing your task', status: 'done' } } },
      ]),
      null
    );
  });
});
