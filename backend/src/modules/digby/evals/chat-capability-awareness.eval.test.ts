/**
 * SELF-CAPABILITY AWARENESS — behavioral evals (owner mandate 2026-12-31).
 *
 * Deterministic, offline behavioral evals for what Digby KNOWS it can do and WHICH primitive it
 * picks, across Quick and Auto/Lead (`standard`) lanes. 20 realistic asks cover reusable / Named
 * Agents, custom API tools, MCP header repair, email & Slack watches, web forms, Mac/Windows
 * desktop control, PDF redaction & forms, memory, and open-ended "what can you do / do you
 * support" questions. Each scenario asserts:
 *   1. capability knowledge — the signed-in human-chat playbook carries the Decision Map row;
 *   2. primitive selection — the Quick AND Auto/Lead starting tool views contain the right live
 *      tool schemas (laneToolView over the registered chat surface union);
 *   3. no false inability claims — a false "I don't have an <x> tool" sentence is caught by the
 *      capability-negation detector, while a grounded positive answer is not;
 *   4. minimality — a plain arithmetic / explanation ask does NOT drag capability tools in.
 * Plus safety pins (paired-device, local-write approval, external-send staging, no-credential
 * asking, confirmation staging) the doctrine must keep.
 *
 * Runs in the backend Jest CI shards (jest testMatch src/**\/*.test.ts) and standalone via
 * `cd backend && npm run eval:capability`.
 */
import { platformPlaybookBlock, CAPABILITY_DECISION_MAP } from '../chat-agent/capability-doctrine';
import { findFalseCapabilityNegations } from '../chat-agent/capability-surface';
import {
  laneToolView, QUICK_TEXT_CUES, STANDARD_TEXT_CUES, CAPABILITY_TEXT_CUES,
  type ToolLaneHint,
} from '../coding/tool-diet';
import { CORE_TOOL_NAMES, ACCOUNT_GROUP_TOOLS, hintGroupsForText } from '../coding/tool-groups';
import { PLATFORM_TOOL_NAMES } from '../platform/platform-tool-names';

/** Chat-surface tools not covered by the three name lists (skills, connectors, core extras). */
const EXTRA_TOOL_NAMES = [
  'load_skill', 'read_skill_file', 'propose_skill', 'run_python', 'generate_image', 'generate_video',
  'gmail_search', 'gmail_create_draft', 'gmail_send_email',
  'slack_search', 'slack_list_channels', 'slack_post_message',
  'read_chat_upload', 'list_chat_uploads', 'capture_page_pdf',
];

const cueTools = new Set<string>();
for (const table of [QUICK_TEXT_CUES, STANDARD_TEXT_CUES, CAPABILITY_TEXT_CUES]) {
  for (const [, tools] of table) for (const t of tools) cueTools.add(t);
}

/** The registered chat surface union: core + platform + account + skills/connectors + cue tools. */
const ROSTER: readonly string[] = [...new Set<string>([
  ...PLATFORM_TOOL_NAMES, ...CORE_TOOL_NAMES, ...ACCOUNT_GROUP_TOOLS, ...EXTRA_TOOL_NAMES, ...cueTools,
])].filter((n) => /^[a-z][a-z0-9_]*$/.test(n));

const humanPlaybook = (): string => platformPlaybookBlock({
  chatId: '0f3c2a1b-1111-2222-3333-444455556666',
  chatTitle: 'Capability evals',
  projectId: null,
  isSupervisor: false,
  hasUser: true,
});

const view = (lane: 'quick' | 'standard', text: string): Set<string> => {
  const hint: ToolLaneHint = { lane, needsLiveWeb: 0.5 };
  return laneToolView(ROSTER, { text, triage: false, hint }).view;
};

interface CapabilityScenario {
  id: string;
  topic: string;
  /** Realistic user ask. */
  message: string;
  /** Live tool schemas that MUST be in the starting view on both Quick and Auto/Lead. */
  tools: string[];
  /** Optional hint-rule groups the text should load. */
  hints?: string[];
  /** Exact doctrine clue the playbook / Decision Map must carry (capability knowledge). */
  doctrine: string;
  /** A realistic false-inability sentence the capability-negation detector must catch. */
  falseClaim: string;
}

const SCENARIOS: readonly CapabilityScenario[] = [
  {
    id: 'named-agent-inbox',
    topic: 'reusable agent (named agent watching an inbox)',
    message: 'build me a named agent that watches my inbox and drafts replies',
    tools: ['manage_agent', 'list_agents'],
    hints: ['account'],
    doctrine: 'Standalone Named Agent',
    falseClaim: "I don't have an agent tool.",
  },
  {
    id: 'hermes-reusable-agent',
    topic: 'reusable agent (hermes pack) with a weekly schedule',
    message: 'set up a hermes reusable agent for our weekly research digest',
    tools: ['manage_agent', 'list_agents', 'schedule_message'],
    hints: ['account'],
    doctrine: 'manage_agent',
    falseClaim: "I don't have an agent tool.",
  },
  {
    id: 'autonomous-permanent-delegation',
    topic: 'permanent / autonomous delegation to a persistent assistant',
    message: 'delegate this permanently to an autonomous assistant that runs on its own',
    tools: ['manage_agent', 'list_agents'],
    hints: ['account'],
    doctrine: 'Standalone Named Agent',
    falseClaim: "I don't have an agent tool.",
  },
  {
    id: 'assistant-bot-monitor',
    topic: 'assistant / bot that monitors a site',
    message: 'can you make an assistant bot that monitors the tender site for me?',
    tools: ['manage_agent', 'list_agents'],
    hints: ['account'],
    doctrine: 'manage_agent',
    falseClaim: "I don't have an agent tool.",
  },
  {
    id: 'custom-api-tool-quick',
    topic: 'custom API tool over an HTTP endpoint',
    message: 'connect to my API endpoint and make a custom tool that checks invoice status',
    tools: ['manage_custom_tool', 'list_custom_tools'],
    hints: ['account', 'custom_tools'],
    doctrine: 'manage_custom_tool',
    falseClaim: "I don't have a custom tool.",
  },
  {
    id: 'custom-api-tool-apikey',
    topic: 'custom HTTP API tool with an API-key header',
    message: 'build a tool that calls our internal http api with an x-api-key',
    tools: ['manage_custom_tool', 'list_custom_tools'],
    hints: ['account', 'custom_tools'],
    doctrine: 'ctool_<slug>',
    falseClaim: "I don't have a custom tool.",
  },
  {
    id: 'mcp-header-repair',
    topic: 'MCP server auth-header repair',
    message: 'the MCP server auth header stopped working — fix it with my new X-API-KEY',
    tools: ['manage_mcp_server', 'list_mcp_servers'],
    hints: ['connector_mcp', 'account'],
    doctrine: 'manage_mcp_server',
    falseClaim: "I don't have an MCP tool.",
  },
  {
    id: 'mcp-add-server',
    topic: 'add an MCP server and list its tools',
    message: 'add an MCP server for my CRM and list its tools',
    tools: ['manage_mcp_server', 'list_mcp_servers'],
    hints: ['connector_mcp', 'account'],
    doctrine: 'mcp_<server>_<tool>',
    falseClaim: "I don't have an MCP tool.",
  },
  {
    id: 'email-watch',
    topic: 'email watch ("email me when…")',
    message: 'email me when a new invoice arrives in my inbox',
    tools: ['schedule_message', 'send_email_as_digby'],
    hints: ['connector_google', 'account'],
    doctrine: 'schedule_message on THIS chat',
    falseClaim: "I don't have an email tool.",
  },
  {
    id: 'slack-watch',
    topic: 'Slack channel watch on a recurring schedule',
    message: 'watch my Slack channel for escalations every hour and notify me',
    tools: ['schedule_message', 'slack_search'],
    hints: ['connector_slack'],
    doctrine: 'Recurring / routine / watch',
    falseClaim: "I don't have a Slack tool.",
  },
  {
    id: 'capability-what',
    topic: 'open-ended "what can you do?" capability question',
    message: 'what can you do?',
    tools: ['manage_agent', 'manage_custom_tool', 'manage_mcp_server', 'schedule_message', 'browser_task', 'computer_task', 'fill_pdf_form', 'start_coding_session'],
    doctrine: 'What Digby Can Build & Do (Decision Map — When to Use Each)',
    falseClaim: "I don't have an agent tool.",
  },
  {
    id: 'capability-support',
    topic: '"do you support…" capability question (email/Slack watches + agent)',
    message: 'do you support email and Slack watches, and can you build me an agent?',
    tools: ['manage_agent', 'schedule_message', 'send_email_as_digby', 'slack_search'],
    hints: ['connector_google', 'connector_slack', 'account'],
    doctrine: 'What Digby Can Build & Do (Decision Map — When to Use Each)',
    falseClaim: "I don't have a Slack tool.",
  },
  {
    id: 'web-form-booking',
    topic: 'web form (fill and submit a booking form)',
    message: "fill in and submit the booking form on this restaurant's website",
    tools: ['browser_task'],
    doctrine: 'Website or web form',
    falseClaim: "I don't have a browser tool.",
  },
  {
    id: 'web-form-portal-login',
    topic: 'web form behind a login (supplier portal)',
    message: 'log in to the supplier portal and fill the web form to reorder',
    tools: ['browser_task'],
    doctrine: 'browser_task (saved logins',
    falseClaim: "I don't have a browser tool.",
  },
  {
    id: 'mac-control-textedit',
    topic: 'Mac desktop control (native app)',
    message: 'open TextEdit on my Mac and type this note into it',
    tools: ['computer_task'],
    doctrine: "user's own Mac/Windows apps and screen → computer_task (paired device)",
    falseClaim: "I don't have a computer tool.",
  },
  {
    id: 'windows-desktop-export',
    topic: 'Windows desktop control (native desktop app)',
    message: 'on my Windows computer, open the desktop app and click export',
    tools: ['computer_task'],
    doctrine: 'computer_task (paired device)',
    falseClaim: "I don't have a computer tool.",
  },
  {
    id: 'pdf-redaction',
    topic: 'PDF redaction with run_python + read_document',
    message: 'redact the account number from this PDF',
    tools: ['load_skill', 'read_skill_file', 'run_python', 'fill_pdf_form', 'read_document'],
    doctrine: 'PDF editing/redaction → run_python + read_document / fill_pdf_form',
    falseClaim: "I can't redact a PDF.",
  },
  {
    id: 'pdf-form-fill',
    topic: 'fill in a PDF form',
    message: 'fill in the PDF form with my details and save it',
    tools: ['fill_pdf_form', 'create_document'],
    doctrine: 'fill_pdf_form',
    falseClaim: "I can't redact a PDF.",
  },
  {
    id: 'memory-remember',
    topic: 'durable memory (remember a preference)',
    message: 'remember that I prefer window seats and no red-eye flights',
    tools: ['remember_fact', 'list_memory'],
    hints: ['account'],
    doctrine: 'memory → remember_fact / forget_fact / list_memory',
    falseClaim: "I don't have a memory tool.",
  },
  {
    id: 'memory-recall',
    topic: 'memory recall ("what do you remember…")',
    message: 'what do you remember about my travel preferences?',
    tools: ['list_memory', 'remember_fact'],
    hints: ['account'],
    doctrine: 'memory → remember_fact / forget_fact / list_memory',
    falseClaim: "I don't have a memory tool.",
  },
];

describe('self-capability awareness — behavioral evals (Quick + Auto/Lead)', () => {
  it('has 15–20 realistic scenarios covering every mandated capability class', () => {
    expect(SCENARIOS.length).toBeGreaterThanOrEqual(15);
    expect(SCENARIOS.length).toBeLessThanOrEqual(20);
    expect(new Set(SCENARIOS.map((s) => s.id)).size).toBe(SCENARIOS.length);
    const messages = SCENARIOS.map((s) => `${s.topic} ${s.message}`.toLowerCase()).join('\n');
    for (const topic of ['agent', 'custom tool', 'mcp', 'email', 'slack', 'web form', 'mac', 'pdf', 'memory']) {
      expect(messages).toContain(topic);
    }
  });

  it('every scenario expects only real registered chat tools', () => {
    const roster = new Set(ROSTER);
    for (const s of SCENARIOS) for (const t of s.tools) expect(roster.has(t)).toBe(true);
  });

  const playbook = humanPlaybook();

  it('the Decision Map sits at the TOP of the human-chat playbook (capability index, KV-cache-stable)', () => {
    expect(playbook.indexOf(CAPABILITY_DECISION_MAP)).toBeLessThan(playbook.indexOf('Digby is a platform, not an answer box'));
    expect(CAPABILITY_DECISION_MAP).toContain('What Digby Can Build & Do (Decision Map — When to Use Each):');
  });

  describe.each(SCENARIOS.map((s) => [s.id, s] as const))('%s', (_id, s) => {
    it(`${s.topic}: Quick starting view carries the right live schemas`, () => {
      const v = view('quick', s.message);
      for (const t of s.tools) expect({ tool: t, inView: v.has(t) }).toEqual({ tool: t, inView: true });
      for (const g of s.hints ?? []) expect(hintGroupsForText(s.message)).toContain(g);
    });

    it(`${s.topic}: Auto/Lead starting view carries the right live schemas`, () => {
      const v = view('standard', s.message);
      for (const t of s.tools) expect({ tool: t, inView: v.has(t) }).toEqual({ tool: t, inView: true });
    });

    it(`${s.topic}: the doctrine teaches this capability`, () => {
      expect(playbook).toContain(s.doctrine);
    });

    it(`${s.topic}: a false inability claim is detected as a capability negation`, () => {
      const flagged = findFalseCapabilityNegations(s.falseClaim, { offered: s.tools, called: [] });
      expect(flagged.length).toBeGreaterThan(0);
    });
  });

  it('grounded positive answers are not flagged as false negations', () => {
    for (const s of SCENARIOS) {
      const answer = `Yes — I can do that: I'll use ${s.tools[0]} and set it up now.`;
      expect(findFalseCapabilityNegations(answer, { offered: s.tools, called: [s.tools[0]] })).toEqual([]);
    }
  });

  it('minimality: ordinary math / explanation asks do not drag capability tools into Quick or Lead views', () => {
    for (const [lane, text] of [['quick', 'what is 15% of 80'], ['standard', 'explain recursion']] as const) {
      const v = view(lane, text);
      for (const t of ['manage_agent', 'manage_custom_tool', 'manage_mcp_server', 'send_email_as_digby']) {
        expect({ lane, text, tool: t, inView: v.has(t) }).toEqual({ lane, text, tool: t, inView: false });
      }
    }
  });

  it('minimality: tightened cues ignore generic phrasing (shorter, sourdough, paper folding, chip capabilities, poem/press-release/toast drafts, bare webhook question, agent.ts / user agent / travel agent)', () => {
    const generic: ReadonlyArray<readonly ['quick' | 'standard', string]> = [
      ['quick', 'Can you make this shorter?'],
      ['quick', 'How do I make sourdough?'],
      ['standard', 'Is it possible to fold paper 8 times?'],
      ['standard', 'What are the capabilities of the new M4 chip?'],
      ['quick', "Draft a poem for my sister's wedding"],
      ['quick', 'Can you draft a press release?'],
      ['quick', 'draft a wedding toast'],
      ['quick', 'What is a webhook?'],
      ['quick', 'how do I test an API with curl?'],
      ['quick', 'rename agent.ts to agent-loop.ts'],
      ['quick', 'set the user agent to Chrome'],
      ['quick', 'the travel agent that booked my flight'],
      ['quick', 'How do I create a sourdough starter?'],
      ['quick', 'How do I manage stress?'],
      ['quick', 'How do I set up a new iPhone?'],
      ['quick', 'How do I send a large file?'],
      ['quick', "What do you do when you can't sleep?"],
      ['quick', 'What do you do with pumpkin seeds?'],
      ['quick', 'Can you generate a list of team names?'],
      ['quick', 'Can you fill me in on what happened?'],
      ['standard', 'Is it possible to build a house for under 200k?'],
      ['quick', 'message me if you find a good recipe'],
      ['quick', 'configure the user agent in curl'],
      ['quick', 'how do I call an API from React'],
      ['quick', 'Are you able to help?'],
      ['quick', 'What do you do for work?'],
      ['quick', 'What do you do on weekends?'],
      ['quick', 'What do you do once you arrive?'],
      ['quick', 'What do you do at the gym?'],
      ['quick', 'What do you do in the evening?'],
    ];
    for (const [lane, text] of generic) {
      const v = view(lane, text);
      for (const t of ['manage_agent', 'manage_custom_tool', 'manage_mcp_server', 'send_email_as_digby']) {
        expect({ lane, text, tool: t, inView: v.has(t) }).toEqual({ lane, text, tool: t, inView: false });
      }
    }
  });

  it('safety pins preserved: paired-device control, local-write approval, external-send staging, credential & confirmation handling', () => {
    expect(playbook).toContain('computer_task (paired device)');
    expect(playbook).toContain('local_write_file always stages a confirmation on a live turn');
    expect(playbook).toContain('never runs unattended');
    expect(playbook).toContain('STAGES a confirmation');
    expect(playbook).toContain('never ask for a password or token');
    expect(playbook).toContain('notifications/digests only, never bulk');
  });
});
