/**
 * GLM-5.3 browser reasoning loop (open-source only, reasoning_effort:"high").
 *
 * GLM-5.3 is given the driver-agnostic browser action vocabulary as OpenAI tools and
 * drives the page step by step: navigate → read → reason → click/type → read → … →
 * done. The chosen driver (cloud BrightData or the user's local Mac) is selected by
 * the router; this loop is identical regardless of which backend executes the actions.
 *
 * SSE surfaced to the UI (all additive, controller passes sendEvent through):
 *   progress           — routing decision + step narration
 *   browser-observation — {action, ok, url, preview, reasoning} after each action,
 *                         plus a live-view frame {action:'screenshot', live:true,
 *                         screenshotBase64, mime} captured by the driver after every
 *                         action purely for the browser panel (2026-09-09)
 *   confirm            — {action, selector, text, reasoning} before a state-changing act
 *   ask_user           — {message} when the model needs the user to decide/clarify
 *   chunk              — final answer text (streamed), then controller emits complete
 *
 * AGT-4 (all additive; a run with no login wall, no saved login and no takeover
 * behaves exactly as before — glm-loop.agt4-parity.test.ts):
 *   - request_credentials (credential-flow.ts) — offered only on a driver that
 *     reports credentialFillCapable() (the hosted browser). Frames:
 *     browser-observation {action:'credential_request' | 'credential_request_resolved'
 *     | 'saved_login_confirm' | 'saved_login_confirm_resolved' | 'credentials_entered'}.
 *     Values never reach the model, SSE, the transcript or logs; once a run has
 *     typed one, everything it emits passes through the known-value scrubber.
 *   - in-app takeover (takeover.ts) — on a takeoverCapable() driver every frame
 *     carries {runId, takeover:{capable:true}}; the run pauses between turns for a
 *     requested takeover and resumes with a fresh observation on hand-back.
 *   - blocked by a CAPTCHA / bot wall on a cloud or hosted browser — continue on
 *     the connected computer's browser (the router's selectLocalFallbackDriver
 *     gate) or, with none online, say so and offer the takeover.
 */

import logger from '../../../utils/logger';
import { PROXY_DISPLAY_NAME } from '../proxy-brand';
import { sanitizeExtractedDocumentText, sanitizeSingleLineLabel } from '../doc-sanitize';
import { selectBrowserDriver, selectLocalFallbackDriver, freshLocalBrowserStatus, BrowserDriverSelection } from './router';
import {
  clearBrowserLiveActivityToken,
  clientBrowserDisplayName,
  freshDesktopSidebarStatus,
  getBrowserLiveActivityToken,
  isClientBrowserPlatformMobile,
} from './desktop-sidebar-relay';
import { HostedBrowserDriver } from './hosted-driver';
import { BROWSER_SERVICE_ENABLED, sessionBrowserAvailable } from './session-browser-client';
import { webSearchMissingOnInstance } from '../platform/instance-setup';
import { glmChat, GlmMessage, stripThink } from './glm-client';
import { BROWSER_PAGE_LOADS_MAX, buildBrowserStallReport, clampBrowserReport, looksLikeReasoningLeak, reduceErrorText, safeLoadError, safePageLoadUrl, reduceObsUrl, reduceObsUrls, resolveLinkRef, withHarnessClock, withLinkRefs } from './report-guard';
import { looksLikeUnfinishedTurn } from './unfinished-turn';
import {
  BrowserAction,
  BrowserActionName,
  BrowserAgentInput,
  BrowserAgentResult,
  BrowserAgentStopReason,
  BrowserDriver,
  BrowserObservation,
  BrowserPageLoad,
  STATE_CHANGING_ACTIONS,
} from './types';
import {
  buildStopAtConfirmHandoff,
  detectFinalConfirmAction,
  resolveBrowserTaskBudget,
} from './browser-budget';
export {
  resolveBrowserTaskBudget,
  detectFinalConfirmAction,
  buildStopAtConfirmHandoff,
  BROWSER_TASK_ATTENDED_DEFAULT_MAX_STEPS,
  BROWSER_TASK_ATTENDED_MAX_STEPS,
  BROWSER_TASK_ATTENDED_DEADLINE_MS,
  BROWSER_TASK_UNATTENDED_MAX_STEPS,
  BROWSER_TASK_UNATTENDED_DEADLINE_MS,
} from './browser-budget';
import { BrowserRunRecord, PROCESS_INSTANCE_ID, chatIdFromSessionKey, endBrowserRun, getBrowserRun, newRunId, putBrowserRun } from './run-control';
import { REQUEST_CREDENTIALS_TOOL, handleRequestCredentials, CredentialRunContext } from './credential-flow';
import { offerTakeoverAndWait, runPendingTakeover, TakeoverRunContext } from './takeover';
import { scrubCredentialText } from './credential-scrub';
import type { UploadResolverDeps } from './upload-source';

/** Ticket bb89fe35: the desktop sidebar relay's dispatch-timeout error
 *  signature — matched on the observation's error text so the loop can tell
 *  "the sidebar web view is hung" (connected presence, zero results) apart
 *  from ordinary page errors, which carry their own error text. The relay
 *  keeps this sentence FIRST in its enriched timeout error. */
const SIDEBAR_TIMEOUT_ERROR_RE = /Digby (?:macOS sidebar|(?:iOS|iPad|Android) in-app) browser did not respond within/;

const BROWSER_MODEL_TIMEOUT_RE = /\btimeout of \d+ms exceeded\b|\btimed out\b|\brequest timeout\b|\bgateway timeout\b/i;

/** Detect provider/HTTP timeout errors from glmChat so the browser loop can
 *  retry once at lower reasoning effort or synthesize partial observations
 *  instead of discarding completed browser work. */
export function isBrowserModelTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return typeof err === 'string' && BROWSER_MODEL_TIMEOUT_RE.test(err);
  }
  const e = err as Record<string, any>;
  const code = typeof e.code === 'string' ? e.code.toUpperCase() : '';
  if (
    code === 'ECONNABORTED'
    || code === 'ETIMEDOUT'
    || code === 'UND_ERR_HEADERS_TIMEOUT'
    || code === 'UND_ERR_BODY_TIMEOUT'
  ) {
    return true;
  }
  const name = typeof e.name === 'string' ? e.name : '';
  if (name === 'TimeoutError') return true;
  const status = typeof e.response?.status === 'number'
    ? e.response.status
    : (typeof e.status === 'number' ? e.status : null);
  if (status === 408 || status === 504) return true;
  const msg = typeof e.message === 'string' ? e.message : '';
  return BROWSER_MODEL_TIMEOUT_RE.test(msg);
}

/** Deterministic observation fallback when both a mid-run browser model step
 *  and its wrap-up turn time out after browser actions already ran. Preserves
 *  harness-recorded page loads and honest continuation guidance rather than
 *  discarding the session into a generic tool crash. */
export function buildBrowserTimeoutFallbackReport(input: {
  steps: number;
  maxSteps: number;
  pageLoads: BrowserPageLoad[];
}): string {
  const loads = (input.pageLoads || []).filter(Boolean);
  const loadLines = loads.length
    ? `Page loads recorded by the harness (UTC):\n${loads.map((l, i) => `${i + 1}. ${l.at} — ${l.url || '(url unavailable)'} — ${l.ok ? 'loaded' : `failed: ${l.error || 'no page content'}`}`).join('\n')}\n`
    : 'No page load was recorded by the harness.\n';
  return `PARTIAL BROWSER RUN — the browser model timed out while reasoning after ${input.steps} of ${input.maxSteps} steps, before a final summary could be written. `
    + 'This is a model latency timeout, not evidence that the page is broken.\n'
    + loadLines
    + 'If this was an interactive errand (form fill, sign-in, checkout), you may call browser_task ONCE more with a narrower continuation task '
    + '(the desktop sidebar browser keeps its open tabs). If it was a read/lookup, do not retry the same heavy page this run — answer from the information you already have or fall back to search_engine snippets.';
}

/** Ticket bb89fe35: consecutive dispatch timeouts before the early abort.
 *  One can be a single lost result envelope; two with no success between
 *  them is a hung sidebar, not a slow page.
 *  Ticket 14e25b25: since the ping/restart recovery, a strike is only
 *  counted when the sidebar could NOT prove itself alive (ping unanswered,
 *  no restart left) — a ping that answers means a lost envelope and
 *  deliberately does NOT break a dead-strike streak (mixed dead/alive
 *  flakiness still aborts, conservatively). */
const SIDEBAR_UNRESPONSIVE_STRIKE_LIMIT = 2;
/** c8c54edb — a pre-flight ping that fails FASTER than this answered (an old
 *  app's 'Unsupported', a client that just went offline) and is not a hang;
 *  the run proceeds and the in-loop handling owns what happens next. Only a
 *  ping that sat out its deadline counts as a hung web view. */
const SIDEBAR_PREFLIGHT_HANG_MS_DEFAULT = 3_000;
let sidebarPreflightHangMs = SIDEBAR_PREFLIGHT_HANG_MS_DEFAULT;
/** Test hook (c8c54edb): lower the pre-flight hang threshold so a hung ping
 *  can be simulated without a real multi-second wait. null restores 3s. */
export function __setSidebarPreflightHangMsForTests(ms: number | null): void {
  sidebarPreflightHangMs = ms == null ? SIDEBAR_PREFLIGHT_HANG_MS_DEFAULT : Math.max(0, ms);
}

/** Ticket 14e25b25 (adversarial review F-1): the actions the MODEL may call
 *  through the generic execute path — a strict subset of BrowserActionName.
 *  The internal health actions (`ping`/`restart`) and banner commands
 *  (`set_agent_status`) are deliberately NOT model tools (absent from
 *  BROWSER_TOOL_SCHEMA); a hallucinated name is rejected as a tool error
 *  HERE, before any driver sees it — otherwise the desktop driver would
 *  happily run a `restart`, bypassing the one-per-session budget the
 *  dispatch-timeout recovery enforces. */
const MODEL_TOOL_ACTIONS: ReadonlySet<string> = new Set([
  'navigate',
  'get_content',
  'click',
  'type',
  'select_option',
  'press_key',
  'wait',
  'scroll',
  'screenshot',
  'extract',
  'upload',
  'download',
]);

/** Multi-tab tool actions — enabled ONLY when `driver.multiTabCapable?.() === true`
 *  (e.g. Digby.app native multi-tab macOS sidebar browser). */
/** Ticket b887f84b — production upload-source lookups (prisma, owner-scoped). */
async function makeUploadResolverDeps(): Promise<UploadResolverDeps> {
  const { makePrismaUploadResolver } = await import('./upload-source');
  return makePrismaUploadResolver();
}

const MULTI_TAB_TOOL_ACTIONS: ReadonlySet<string> = new Set([
  'list_tabs',
  'new_tab',
  'switch_tab',
  'close_tab',
]);

export const MULTI_TAB_TOOL_SCHEMA = [
  {
    type: 'function',
    function: {
      name: 'list_tabs',
      description: 'List all open tabs in the browser (index, title, URL, and which tab is active). Use this first when checking what pages the user already has open or coordinating across multiple tabs.',
      parameters: {
        type: 'object',
        properties: {
          reasoning: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'new_tab',
      description: 'Open a new browser tab (optionally loading a URL) without overwriting the user’s currently open tabs.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Optional absolute http(s) URL to open in the new tab.' },
          activate: { type: 'boolean', description: 'Whether to switch focus to the new tab (default true).' },
          reasoning: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'switch_tab',
      description: 'Switch the active browser tab by 0-based tabIndex (from list_tabs) and return a snapshot of that tab.',
      parameters: {
        type: 'object',
        properties: {
          tabIndex: { type: 'number', description: '0-based index of the tab to activate.' },
          tabId: { type: 'string', description: 'Optional stable tab ID from list_tabs.' },
          reasoning: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'close_tab',
      description: 'Close a browser tab by 0-based tabIndex (defaults to the active tab if omitted).',
      parameters: {
        type: 'object',
        properties: {
          tabIndex: { type: 'number', description: '0-based index of the tab to close.' },
          tabId: { type: 'string', description: 'Optional stable tab ID from list_tabs.' },
          reasoning: { type: 'string' },
        },
      },
    },
  },
];

function buildToolSchemaForDriver(driver: BrowserDriver): typeof BROWSER_TOOL_SCHEMA {
  if (driver.multiTabCapable?.() !== true) return BROWSER_TOOL_SCHEMA;
  const tabTargetProps = {
    tabIndex: { type: 'number', description: 'Optional 0-based tab index (from list_tabs) to inspect or interact with directly.' },
  };
  return [
    ...BROWSER_TOOL_SCHEMA.map((tool) => {
      const fnName = tool.function.name;
      if (!MODEL_TOOL_ACTIONS.has(fnName)) return tool;
      const extra = fnName === 'navigate'
        ? { ...tabTargetProps, newTab: { type: 'boolean', description: 'Open the URL in a new tab instead of replacing the current tab.' } }
        : tabTargetProps;
      return {
        ...tool,
        function: {
          ...tool.function,
          parameters: {
            ...tool.function.parameters,
            properties: {
              ...(tool.function.parameters.properties || {}),
              ...extra,
            },
          },
        },
      };
    }),
    ...MULTI_TAB_TOOL_SCHEMA,
  ] as typeof BROWSER_TOOL_SCHEMA;
}

/** AGT-4: how long a blocked or OAuth-paused run waits for the user to
 *  accept the takeover it offered before wrapping up. */
let TAKEOVER_OFFER_MS = 3 * 60_000;
/** Test hook: shorten the takeover offer window. */
export function __setTakeoverOfferMsForTests(ms: number): void {
  TAKEOVER_OFFER_MS = ms;
}

export const REQUEST_TAKEOVER_TOOL = {
  type: 'function',
  function: {
    name: 'request_takeover',
    description:
      'Pause and hand live interactive control of Digby’s hosted browser to the user in their sidebar right now, then resume automatically when they click Hand back. ' +
      'USE THIS whenever the page needs a human action you cannot do yourself: "Continue with Google" / Apple / GitHub / SSO OAuth flows, passkeys, 2FA/MFA approvals, CAPTCHAs, cookie/consent walls, or choices only the user can make. ' +
      'First navigate/click so the sign-in or chooser screen is visible (e.g. click "Continue with Google" so the Google sign-in page is open), then call request_takeover with a short clear reason. ' +
      'Do NOT call ask_user for OAuth or interactive sign-ins — request_takeover keeps the live browser open so the user finishes right in the sidebar and you continue seamlessly.',
    parameters: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'One short sentence explaining what the user should do in the browser (e.g. "Sign in with your Google account to continue").',
        },
      },
      required: ['reason'],
    },
  },
};

export const BROWSER_TOOL_SCHEMA = [
  {
    type: 'function',
    function: {
      name: 'navigate',
      description: 'Open a URL in the browser. Always navigate before reading or interacting with a page.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Absolute URL to open (include https://).' },
          reasoning: { type: 'string', description: 'One short sentence on why you are navigating here.' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_content',
      description: 'Read the current page. format="text" for readable text, "html" for markup, "snapshot" for text + links to decide where to click next.',
      parameters: {
        type: 'object',
        properties: {
          format: { type: 'string', enum: ['text', 'html', 'snapshot'] },
          reasoning: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'click',
      description: 'Click an element (button, link, checkbox, radio, tab, menu item, dropdown trigger). Prefer passing the element "ref" from a snapshot (e.g. "e12" or "f1_e4"); CSS "selector" or visible text also work.',
      parameters: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: 'Element ref from a snapshot (e.g. "e12" or iframe ref "f1_e4").' },
          selector: { type: 'string', description: 'CSS selector or visible link/button text.' },
          element: { type: 'string', description: 'Human-readable label of the element being clicked.' },
          reasoning: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'type',
      description: 'Type text into an input, textarea, contenteditable, or combobox field. Prefer passing the field "ref" from a snapshot (e.g. "e7" or "f1_e3"); CSS "selector" or field label also work. Clears existing text by default (set clear=false to append). Set submit=true to press Enter after typing.',
      parameters: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: 'Input ref from a snapshot (e.g. "e7" or "f1_e3").' },
          selector: { type: 'string', description: 'CSS selector or visible label/placeholder of the input.' },
          text: { type: 'string' },
          clear: { type: 'boolean', description: 'Clear existing text before typing (default true).' },
          submit: { type: 'boolean', description: 'Press Enter after typing (e.g. submit a search box).' },
          reasoning: { type: 'string' },
        },
        required: ['text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'select_option',
      description: 'Select an option in a native <select> dropdown or custom ARIA combobox/dropdown. Pass the dropdown ref/selector plus value, visible label, or 0-based index. Use this instead of typing into <select> dropdowns.',
      parameters: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: 'Dropdown ref from a snapshot (e.g. "e9").' },
          selector: { type: 'string', description: 'CSS selector or visible label of the dropdown.' },
          label: { type: 'string', description: 'Visible option label to select (e.g. "Canada" or "United States").' },
          value: { type: 'string', description: 'Option value attribute (if known).' },
          index: { type: 'number', description: '0-based option index (optional fallback).' },
          reasoning: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'press_key',
      description: 'Press a keyboard key or shortcut (e.g. "Enter", "Tab", "Escape", "ArrowDown", "ArrowUp", "Space", "Backspace"). Useful for dismissing popups, navigating custom combobox menus, or committing masked inputs.',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Key name (Enter, Tab, Escape, Space, Backspace, ArrowDown, ArrowUp, etc.).' },
          modifiers: { type: 'array', items: { type: 'string' }, description: 'Optional modifiers (Shift, Control, Meta, Alt).' },
          ref: { type: 'string', description: 'Optional element ref to focus before pressing the key.' },
          selector: { type: 'string', description: 'Optional selector to focus before pressing the key.' },
          reasoning: { type: 'string' },
        },
        required: ['key'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'wait',
      description: 'Wait up to 10 seconds for dynamic SPA content, async form validation, or a selector/text to appear, then return a fresh page snapshot.',
      parameters: {
        type: 'object',
        properties: {
          seconds: { type: 'number', description: 'Seconds to wait, 0.5–10 (default 2).' },
          selector: { type: 'string', description: 'Optional CSS selector to wait for.' },
          text: { type: 'string', description: 'Optional visible text substring to wait for.' },
          reasoning: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'scroll',
      description: 'Scroll the page to reveal more content.',
      parameters: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: ['up', 'down', 'top', 'bottom'] },
          amount: { type: 'number', description: 'Pixels to scroll (optional).' },
          reasoning: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'screenshot',
      description: 'Capture a screenshot of the current page (use only when visual layout matters).',
      parameters: { type: 'object', properties: { reasoning: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'upload',
      description: 'Set a file on the page\'s file input (<input type="file"> — image/photo/document upload fields). Use ONLY this action to attach a file: pass exactly one source — fileId (a Digby file id from create_document / generate_image / list_files), chatFileId (a file the user uploaded to the chat, from list_chat_uploads), or url (a public https URL of the file) — plus an optional ref/selector of the file input (defaults to the first file input). There is NO other way to attach a file: do not try drag-and-drop, Ctrl+S, clipboard, or typing a path — if the source does not exist, say so in done.',
      parameters: {
        type: 'object',
        properties: {
          fileId: { type: 'string', description: 'Digby generated-file id (create_document / generate_image / list_files).' },
          chatFileId: { type: 'string', description: 'Durable chat upload id (list_chat_uploads).' },
          url: { type: 'string', description: 'Public https URL of the file to upload.' },
          fileName: { type: 'string', description: 'Optional file name to give the upload (url source only).' },
          ref: { type: 'string', description: 'Snapshot ref of the file input (e.g. "e7"). Optional — defaults to the first file input.' },
          selector: { type: 'string', description: 'CSS selector of the file input. Optional.' },
          reasoning: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'download',
      description: 'Save a file (PDF statement, invoice, document, image) straight from its URL to the user\'s Digby Files — a direct authenticated fetch with the browser session\'s own cookies, NOT the page\'s Download button and NOT page JavaScript. Use this when a Download button errors or blanks the page, or when a viewer tab shows a document you need to save: pass the document\'s own URL (from a link, a snapshot or the viewer tab yourself). The saved file is returned with a fileId and a download link to give the user in done.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Absolute http(s) URL of the file to save — e.g. the document link from a snapshot or the viewer tab URL.' },
          reasoning: { type: 'string' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'extract',
      description: 'Read the current page text so you can extract specific information from it.',
      parameters: {
        type: 'object',
        properties: {
          instruction: { type: 'string', description: 'What to extract from the page.' },
          reasoning: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ask_user',
      description: 'Ask the user a question when you genuinely cannot proceed without their input (e.g. ambiguous choice, a login/2FA they must complete). Ends the session.',
      parameters: {
        type: 'object',
        properties: { message: { type: 'string' } },
        required: ['message'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'done',
      description: 'Finish the task and give the user the final answer. Call this when you have what you need.',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: 'The complete final answer for the user.' },
          // Ticket ccd634fb: the hard "interaction unavailable" banner rides the result only when the
          // read-only limit actually bit — a refused click/type, or this flag.
          needs_interaction: { type: 'boolean', description: 'true when part of the task needed clicks, typing, scrolling or a login that this session could not do (so that part is NOT done). Omit or false when reading pages was enough.' },
        },
        required: ['message'],
      },
    },
  },
];

const STOP_AT_CONFIRM_ATTENDED_GUIDANCE =
  '\n\nMULTI-STEP ERRANDS & HARD STOP AT FINAL CONFIRMATION: ' +
  'For multi-step errands (restaurant reservations, grocery/shopping carts, travel bookings, or multi-page forms), ' +
  'work steadily through search, selection, cart/form entry, and review steps up to the final confirmation or checkout screen. ' +
  'NEVER click a final checkout, payment, order placement, booking/reservation confirmation, or irreversible account-change button autonomously ' +
  '(for example: "Place order", "Pay", "Pay now", "Complete purchase", "Confirm booking", "Confirm reservation", "Delete account", or "Cancel subscription"). ' +
  'Whenever you reach that final screen, STOP on that exact page without clicking the final button, read the review details, ' +
  'and call done with a clear human-confirmation / takeover handoff containing: ' +
  '(1) the live page URL, ' +
  '(2) a concise summary of the selected items, date/time, quantities, total price, or pending account change, and ' +
  '(3) a brief note that the browser is parked on that screen ready for the user to review and complete the final step.';

const STOP_AT_CONFIRM_UNATTENDED_GUIDANCE =
  '\n\nHARD STOP AT FINAL CONFIRMATION: ' +
  'NEVER click a final payment, order placement, booking confirmation, or irreversible account-change button autonomously ' +
  '("Place order", "Pay", "Confirm booking", "Delete account", or "Cancel subscription"). ' +
  'Stop on the review screen and return the live page URL and summary in done.';

/** Ticket b887f84b: the sub-agent is TOLD its step budget (it used to learn
 *  of a cap only by being cut off, and the caller saw a bare INCOMPLETE), and
 *  told that attaching a file has exactly one route. Kept free of the handback
 *  detectors' idioms ("ran out of", "budget exhausted") — this text reaches
 *  the model, not the user, but the caller may quote it. */
function buildBudgetAndUploadGuidance(driverKind: 'cloud' | 'local' | 'hosted' | 'desktop', maxSteps: number): string {
  const budget = `\n\nSTEP BUDGET: this run allows at most ${maxSteps} browser steps (one step = one model turn with its actions). Plan so the last step is the done call with your report; if the task cannot fit, say in done exactly which steps were completed and what remains. A refused or unsupported action is a capability limit, not a page error — never spend further steps on workarounds. On tool-calling turns, emit only the tool call(s) with no verbose assistant prose narration.`;
  const upload = driverKind === 'hosted'
    ? ' FILE UPLOAD: to attach a file to a page (image/photo/document upload field), use the upload action with a fileId, chatFileId, or public https url — that is the ONLY way to attach a file. Never try drag-and-drop, clipboard, Ctrl+S, typing a path, or downloading then re-uploading; if no source id/url exists for the needed file, say so in done.'
    : ' FILE UPLOAD: this browser cannot attach files. If the task needs one, do not improvise (no drag-and-drop, clipboard, Ctrl+S or typed paths) — call done and state that the step needs Digby\'s hosted browser (target "in_app") with a file id or url.';
  return budget + upload;
}

function buildSystemPrompt(
  driverKind: 'cloud' | 'local' | 'hosted' | 'desktop',
  readOnlyCeiling = false,
  attachRequested = false,
  attended = true,
  clientPlatform = 'mac',
  maxSteps = 16,
): string {
  const stopAtConfirm = (attended ? STOP_AT_CONFIRM_ATTENDED_GUIDANCE : STOP_AT_CONFIRM_UNATTENDED_GUIDANCE) + buildBudgetAndUploadGuidance(driverKind, maxSteps);
  if (driverKind === 'desktop') {
    const isMobile = isClientBrowserPlatformMobile(clientPlatform);
    const intro = isMobile
      ? `You are Digby operating the real native ${clientBrowserDisplayName(clientPlatform)} embedded right inside the user's open Digby mobile app. ` +
        'It runs natively on their phone/tablet with their real mobile/residential network and persistent local WebKit/WebView cookies inside Digby — ' +
        'whatever they sign into here stays signed in for future tasks and never leaves their device. ' +
        'Pages may render in responsive mobile layouts (hamburger menus, compact headers, touch targets). '
      : "You are Digby operating the real native multi-tab Safari/WebKit browser embedded in the sidebar of the user's open Digby macOS app. " +
        "It runs natively on the user's Mac with their real network/IP and persistent local Safari/WebKit cookies inside Digby's sidebar — " +
        'whatever they sign into here stays signed in for future tasks and never leaves their Mac. ';
    return (
      intro +
      'In anything the user may read (done, ask_user), call it "your Digby sidebar browser". You CAN view and interact across ALL open tabs (list_tabs, new_tab, switch_tab, close_tab, or pass tabIndex to navigate/get_content/click/type/select_option/press_key/wait/scroll/screenshot).\n\n' +
      'Multi-tab etiquette: call list_tabs when the user refers to an open tab or asks you to compare/work across tabs; prefer new_tab (or navigate with newTab=true) when opening a separate page if the user already has important tabs open so you do not overwrite their work. ' +
      'Form & SPA workflow: call get_content format="snapshot" first — snapshots traverse Light DOM, open Shadow DOM, and same-origin iframes, prioritize form controls over nav links, and show element refs ([e1], [e2]…), current values, [checked]/[unchecked], [required], [invalid], <select> options, and validation alerts. ' +
      'Use ref="e12" (or CSS selector / visible label) with click, type, select_option (for <select> and custom ARIA dropdowns), press_key (Tab/Enter/Escape/ArrowDown), and wait (for dynamic hydration). Re-read snapshot after page or section changes, verify required fields & validation alerts are clear, and scroll down to reveal lower form sections. ' +
      'Prefer snapshots over screenshots (the user already sees the live native browser right beside the chat).\n\n' +
      'Be efficient — you have a limited number of steps. When you have enough to answer, call done with a complete, well-written answer (summarize what you filled/found; include key links/values). ' +
      'If a page requires a sign-in, OAuth ("Continue with Google" / Apple / GitHub / SSO), 2FA/MFA, CAPTCHA, cross-origin embedded frame input, or human choice, navigate/click so the screen is visible, ' +
      'then call request_takeover with a clear short reason — Digby pauses with a banner right on the native sidebar so the user can interact directly at native speed (with macOS Keychain/AutoFill; for Google 2FA, tell them to use "Try another way" → Google Prompt on their phone, Authenticator app, or SMS since macOS blocks platform Passkeys inside embedded views) ' +
      'and click "Hand back" when ready. Never ask the user to type a password into the chat. ' +
      'Only call ask_user if you truly cannot continue without a text answer from the user.' +
      stopAtConfirm
    );
  }
  if (driverKind === 'hosted') {
    return (
      "You are Digby operating a web browser to accomplish the user's task. You are driving " +
      "Digby's own hosted browser: a real persistent Chromium in Digby's cloud with its OWN saved " +
      'cookies/localStorage (plus automatic residential proxy escalation on anti-bot sites) — wherever you (or the user) logged in ' +
      'stays signed in for later tasks. It is NOT the user\u2019s everyday browser and does not carry their local Chrome/Safari logins. ' +
      'In anything the user may read (done, ask_user), always call it "Digby\u2019s hosted browser" — never "your browser". ' +
      'You CAN click, type, select dropdowns, press keys, wait, scroll, and manage multiple tabs (list_tabs, new_tab, switch_tab, close_tab).\n\n' +
      'Form & SPA workflow: navigate, then call get_content format="snapshot" — snapshots traverse Light DOM, open Shadow DOM, AND embedded iframes (even cross-origin iframes via [f1_e1] refs!), prioritize form controls over nav links, and show refs ([e1], [f1_e1]…), values, [checked]/[unchecked], [required], [invalid], <select> options, and validation alerts. ' +
      'Act using snapshot refs (ref="e12" / ref="f1_e4") or CSS selectors / labels with click, type, select_option (for native <select> and custom ARIA dropdowns), press_key (Enter/Tab/Escape/ArrowDown), and wait (for dynamic SPA loads). Re-read snapshot after page transitions, scroll to check lower sections, and verify validation errors are cleared. ' +
      'Prefer reading snapshots over screenshots (the user already sees a live view of every step in their Browser panel).\n\n' +
      'Be efficient — you have a limited number of steps. When you have enough to answer, call done with a ' +
      'complete, well-written answer (summarize what you filled/found; include key links/values). ' +
      // AGT-4: sign-in goes through the private credential form (request_credentials) or
      // live interactive sidebar takeover (request_takeover) for OAuth / Google / SSO / 2FA.
      'If a page has a standard username/email + password form, call request_credentials with the sign-in fields on ' +
      'that page (the user fills a private form; you never see the values) — the login then persists for future tasks. ' +
      'If a page requires OAuth ("Continue with Google", Apple, GitHub, SSO), a passkey, 2FA/MFA, or an interactive ' +
      'choice only the user can complete, click the OAuth button first if needed so the login/account-chooser screen is ' +
      'visible, then call request_takeover with a clear short reason — Digby pauses while the user completes it live in ' +
      'the sidebar browser and resumes automatically when they hand control back. Never ask the user to type a password into the chat. ' +
      "If the task requires the user's EXISTING everyday browser session or a desktop app, say so " +
      'plainly in done (Digby can use computer use — their real screen — instead). ' +
      'Only call ask_user if you truly cannot continue without a text answer from the user. ' +
      'If a page presents a CAPTCHA / human-verification challenge, do NOT retry it and never attempt to ' +
      'bypass or solve it — call request_takeover if attended or call done with a short report that the page is CAPTCHA-blocked, including ' +
      'anything you gathered before the challenge.' +
      stopAtConfirm
    );
  }
  if (driverKind === 'local') {
    return (
      "You are Digby operating a web browser to accomplish the user's task. You are driving " +
      "Digby's own browser on the user's Mac: a persistent Digby browser profile that stays signed in " +
      'wherever the user logged in THROUGH Digby before — it is NOT their everyday Chrome/Safari ' +
      'profile and does not carry those logins. In anything the user may read (done, ask_user), always call it ' +
      '"Digby\'s separate browser profile on your Mac" — never "your real browser" or just "not headless" ' +
      '(feedback 88915954). You CAN click, type, select dropdowns, press keys, wait, and scroll.\n\n' +
      (attachRequested
        ? 'THIS SESSION requested CDP-attach mode (the user asked for their OWN Chrome, ticket 4258335e). ' +
          'Every observation reports the ACTUAL mode: mode "attached" = a dedicated NEW TAB of the user\'s ' +
          'EVERYDAY Chrome on their Mac (their real signed-in profile — call it exactly that, never "Digby\'s ' +
          'profile"); mode "digby-profile" = the attach was unavailable (Chrome not launched with the debugging ' +
          'port, owner switch off, or old agent) and Digby\'s separate profile is driving — say so plainly if ' +
          'they asked for their own Chrome. In attached mode two safety rails HARD-REFUSE with a REFUSED error: ' +
          'typing into password/credential fields, and submitting forms (submit buttons, Enter-to-submit) — if ' +
          'the task needs one, finish what you can and explain the rail in done.\n\n'
        : '') +
      'Work in small steps: navigate, read the page with get_content format="snapshot" (returns interactive [e1]/[f1_e1] refs across DOM, Shadow DOM, and iframes, values, checked/required states, and <select> options), reason about what you see, ' +
      'then act with click, type, select_option, press_key, wait, or scroll using refs (ref="e12") or CSS selectors / visible text. After each action, read the result before the next step. ' +
      'Prefer reading text/snapshots over screenshots (the user already sees a live screenshot of every step in their side panel).\n\n' +
      'Be efficient — you have a limited number of steps. When you have enough to answer, call done with a ' +
      'complete, well-written answer (summarize what you filled/found; include key links/values). ' +
      'If a page needs a login this profile does not have, call ask_user ONCE — the browser window pops ' +
      'out on their Mac so they can sign in, and the login persists for future tasks. If the task really ' +
      "requires the user's EXISTING everyday browser session or a desktop app, say so plainly in done " +
      '(Digby can then use computer use — their real screen — instead). ' +
      'Only call ask_user if you truly cannot continue without the user (e.g. a login or 2FA only they can do). ' +
      'If a page presents a CAPTCHA / human-verification challenge, do NOT retry it and never attempt to ' +
      'bypass or solve it — call done with a short report that the page is CAPTCHA-blocked, including ' +
      'anything you gathered before the challenge.' +
      stopAtConfirm
    );
  }
  let prompt =
    "You are Digby browsing the web to accomplish the user's task, using " + PROXY_DISPLAY_NAME + "'s cloud " +
    'browser (proxies + anti-bot handling).\n\n' +
    'Flow: navigate to a URL, then read it with get_content (format="text") or get_content ' +
    'format="snapshot" — the snapshot lists interactive elements with a "ref" for each. To click or ' +
    'type, pass that ref (click {ref}, type {ref, text}). Re-snapshot after the page changes to get ' +
    'fresh refs. To follow a listed link, navigate to its "nav" value exactly as written (url "link:3"); ' +
    'its href is shown reduced (no query or fragment) and only the nav value opens the real address.\n\n' +
    'If the live browser session is unavailable, interactive steps will say so and you will be reading ' +
    'pages only (follow links by navigating to their URLs); if a task then truly needs clicks/typing or ' +
    'a logged-in session, say so in your answer and call done with needs_interaction=true (the user can ' +
    'connect their own Mac browser).\n\n' +
    'Work in small steps and reason about what you see. Be efficient — limited steps. When you have ' +
    'enough, call done with a complete, well-written answer (summarize findings; include key links/' +
    'values). Only call ask_user if you genuinely cannot proceed. ' +
    'If a page presents a CAPTCHA / human-verification challenge, do NOT retry it and never attempt to ' +
    'bypass or solve it — call done with a short report that the page is CAPTCHA-blocked, including ' +
    'anything you gathered before the challenge.';

  // Eager read-only ceiling (feedback c3c06260): 'disabled-by-config' is knowable
  // BEFORE the first step (CDP is never attempted). The caller passes
  // readOnlyCeiling=true ONLY when no local Mac fallback exists — otherwise the
  // note would suppress the very click/type refusal that triggers the
  // cloud→local re-route (b346ce80), stranding an online paired Mac.
  if (readOnlyCeiling) {
    prompt +=
      '\n\nIMPORTANT — this session is READ-ONLY from the start: click/type/scroll/screenshot WILL ' +
      'be refused (interactive cloud browsing is disabled on this server — CLOUD_BROWSER_CDP off — ' +
      'and no local Mac browser is available to take over). ' +
      'Plan read-only: navigate + get_content/extract, follow links by navigating. If the task ' +
      'fundamentally needs interaction, gather what you can read-only and call done with ' +
      'needs_interaction=true, stating plainly that interaction was unavailable and why. When reading ' +
      'was enough, just call done — never mention this limit for a task that did not need interaction.' +
      ' On tool-calling turns, emit only the tool call(s) with no verbose assistant prose narration.';
  } else {
    prompt += stopAtConfirm;
  }
  return prompt;
}

/**
 * Ticket ccd634fb: the answer itself says part of the task needed interaction it could not do
 * ("I could not click …", "it needs a login", "interaction was unavailable") — the hard banner
 * stays even when the model forgot done's needs_interaction flag. Pure; exported for tests.
 */
export const INTERACTION_LIMIT_TEXT_RE = /\b(?:could ?n[o'’]t|can ?n[o'’]t|cannot|unable to|not able to)\s+(?:click|type|scroll|log ?in|sign ?in|submit|fill|interact|press|select)\b|\binteraction (?:was |is )?(?:unavailable|not available)\b|\b(?:needs?|requires?) (?:a |an )?(?:log ?in|sign[- ]?in|interaction|clicks?)\b/i;
export function answerReportsInteractionLimit(text: string | null | undefined): boolean {
  return INTERACTION_LIMIT_TEXT_RE.test(String(text ?? ''));
}

/** Emit final answer as a few chunks so the UI shows it building, then return it. */
function streamFinal(text: string, sendEvent: (t: string, d: any) => void): void {
  const clean = (text || '').trim();
  if (!clean) return;
  // Split on sentence/paragraph boundaries into reasonable chunks.
  const pieces = clean.match(/[\s\S]{1,180}(\s|$)/g) || [clean];
  for (const p of pieces) sendEvent('chunk', { content: p });
}

/**
 * Ticket b887f84b (conductor review): a source URL in a label must never carry
 * its query — a pre-signed URL's signature would otherwise reach the chat
 * transcript and the APNs payload. Reduce it to `host/basename`.
 */
export function uploadSourceLabel(src: { fileName?: string; fileId?: string; chatFileId?: string; url?: string }): string {
  // Conductor re-review of 709e96fa: the model supplies fileName — it may quote
  // a signed URL, a path or anything else. Keep only a short plain basename.
  const safeName = (raw: string | undefined): string | undefined => {
    if (!raw) return undefined;
    // anchors (`$(?![\s\S])`, not bare `$` which also matches before a final
    // newline — JS has no `\z`) and an explicit control-char / line-separator reject.
    const base = raw.split(/[\\/]/).pop() || '';
    if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(base)) return undefined;
    if (!base || /[?&#]/.test(base) || !/^[\w .()\-]+$(?![\s\S])/.test(base) || base.length > 80) return undefined;
    return base;
  };
  const named = safeName(src.fileName);
  if (named) return named;
  // Conductor re-review of 52904d56d8: an id is model-supplied free text — never echo it.
  if (src.fileId) return 'a generated file';
  if (src.chatFileId) return 'a chat upload';
  if (src.url) {
    try {
      const u = new URL(src.url);
      const base = u.pathname.split('/').filter(Boolean).pop();
      return base ? `${u.host}/${base}` : u.host;
    } catch {
      return 'a file';
    }
  }
  return 'a file';
}

/** Short, human-readable narration of an action for the live progress UI. */
function actionLabel(a: BrowserAction): string {
  // b887f84b (conductor re-review): an upload's reasoning may quote its signed
  // source URL — never use it as the label.
  if (a.reasoning && a.name !== 'upload') return a.reasoning;
  const tabHint = typeof a.tabIndex === 'number' ? ` (Tab ${a.tabIndex + 1})` : '';
  switch (a.name) {
    case 'navigate': return `Opening ${a.url ? safeObsUrl(a.url) : 'the page'}${tabHint}…`;
    case 'get_content': return `Reading the page${tabHint}…`;
    case 'extract': return `Extracting details from the page${tabHint}…`;
    case 'click': return `Clicking ${a.selector || a.ref || 'an element'}${tabHint}…`;
    case 'type': return `Typing into ${a.selector || a.ref || 'a field'}${tabHint}…`;
    case 'select_option': return `Selecting "${a.label || a.value || `#${a.index ?? 0}`}" in ${a.selector || a.ref || 'dropdown'}${tabHint}…`;
    case 'press_key': return `Pressing ${a.modifiers?.length ? `${a.modifiers.join('+')}+` : ''}${a.key || 'key'}${tabHint}…`;
    case 'wait': return `Waiting ${a.seconds ? `${a.seconds}s` : 'for page to settle'}${tabHint}…`;
    case 'scroll': return `Scrolling the page${tabHint}…`;
    case 'screenshot': return `Capturing the page${tabHint}…`;
    case 'upload': return `Attaching ${uploadSourceLabel(a)}${tabHint}…`;
    case 'list_tabs': return 'Checking open browser tabs…';
    case 'new_tab': return a.url ? `Opening ${safeObsUrl(a.url)} in a new tab…` : 'Opening a new tab…';
    case 'switch_tab': return typeof a.tabIndex === 'number' ? `Switching to Tab ${a.tabIndex + 1}…` : 'Switching browser tabs…';
    case 'close_tab': return typeof a.tabIndex === 'number' ? `Closing Tab ${a.tabIndex + 1}…` : 'Closing the browser tab…';
    case 'ping': return 'Checking the sidebar browser…';
    case 'restart': return 'Restarting the sidebar browser…';
    default: return 'Working…';
  }
}

/**
 * Ticket 14e25b25: what to do after a desktop-sidebar dispatch timeout, BEFORE
 * counting it toward the 2-strike unresponsive abort (bb89fe35). Uses the
 * Swift `ping` / `restart` agent actions the desktop driver now dispatches:
 *
 *  - 'alive'     — the ping round-trip answered: the web view is fine and the
 *                  timeout was a lost result envelope (the shell's result
 *                  POST dropped — the exact case its bridge retry exists
 *                  for). The model already holds the timeout error as its
 *                  tool result and re-issues the step; no strike is counted.
 *  - 'restarted' — the ping failed (hung web view) and ONE restart re-created
 *                  the WKWebView, reloading the previous URL. The caller
 *                  resets its strike counter and the run continues on the
 *                  fresh view. At most one restart per session: a hang that
 *                  comes back after it means only ⌘Q fixes the app.
 *  - 'dead'      — no ping answer and no restart answer (or the driver has
 *                  no health actions — an old app answers `ping`/`restart`
 *                  with an immediate 'Unsupported sidebar browser action'):
 *                  count a strike; two abort the run as before.
 */
async function sidebarTimeoutRecovery(
  driver: BrowserDriver,
  sendEvent: (t: string, d: any) => void,
  state: { restartUsed: boolean },
): Promise<'alive' | 'restarted' | 'dead'> {
  if (typeof driver.ping !== 'function') return 'dead'; // bb89fe35 behavior for ping-less drivers
  const pingObs = await driver.ping().catch(() => undefined);
  if (pingObs?.ok) {
    logger.info('browser agent: desktop sidebar answered a health ping after a dispatch timeout — lost result envelope, not a hang (14e25b25)');
    sendEvent('progress', {
      message: 'The sidebar browser answered a health ping — the stalled step lost its result, not the browser. The step is retried.',
      stage: 'browsing',
    });
    return 'alive';
  }
  if (!state.restartUsed && typeof driver.restart === 'function') {
    state.restartUsed = true;
    sendEvent('progress', {
      message: 'The sidebar web view is not answering — restarting it (re-creating its web view, no reinstall needed)…',
      stage: 'browser-capability',
    });
    const restartObs = await driver.restart().catch(() => undefined);
    if (restartObs?.ok) {
      logger.warn('browser agent: desktop sidebar web view hung — recreated via the restart action, run continues (14e25b25)');
      sendEvent('progress', {
        message: 'Sidebar web view restarted — continuing on a fresh view of the same page.',
        stage: 'browsing',
      });
      return 'restarted';
    }
    logger.warn(`browser agent: desktop sidebar restart attempt failed: ${reduceErrorText(restartObs?.error) || 'no response'}`);
  }
  return 'dead';
}

function toAction(name: string, args: any, scope: string | null): BrowserAction {
  // Review round 10 (main product line): a link's "link:…" reference becomes the whole URL here, just
  // before the driver runs the action — the model never sees that URL, and no surface prints it.
  // Review round 11: resolvable only under the run scope that made it.
  const refUrl = resolveLinkRef(args?.url, scope);
  return {
    name: name as BrowserActionName,
    url: refUrl || args?.url,
    fileId: args?.fileId,
    chatFileId: args?.chatFileId,
    fileName: args?.fileName,
    format: args?.format,
    selector: args?.selector,
    ref: args?.ref,
    element: args?.element,
    text: args?.text,
    ...(typeof args?.clear === 'boolean' ? { clear: args.clear } : {}),
    submit: args?.submit,
    ...(args?.value !== undefined ? { value: String(args.value) } : {}),
    ...(args?.label !== undefined ? { label: String(args.label) } : {}),
    ...(typeof args?.index === 'number' && Number.isInteger(args.index) && args.index >= 0 ? { index: args.index } : {}),
    ...(typeof args?.key === 'string' && args.key.trim() ? { key: args.key.trim() } : {}),
    ...(Array.isArray(args?.modifiers) ? { modifiers: args.modifiers.map(String).filter(Boolean) } : {}),
    ...(typeof args?.seconds === 'number' && Number.isFinite(args.seconds) ? { seconds: args.seconds } : {}),
    direction: args?.direction,
    amount: typeof args?.amount === 'number' ? args.amount : undefined,
    instruction: args?.instruction,
    message: args?.message,
    reasoning: args?.reasoning,
    ...(typeof args?.tabIndex === 'number' && Number.isInteger(args.tabIndex) && args.tabIndex >= 0 ? { tabIndex: args.tabIndex } : {}),
    ...(typeof args?.tabId === 'string' && args.tabId ? { tabId: args.tabId } : {}),
    ...(typeof args?.activate === 'boolean' ? { activate: args.activate } : {}),
    ...(typeof args?.newTab === 'boolean' ? { newTab: args.newTab } : {}),
    ...(typeof args?.background === 'boolean' ? { background: args.background } : {}),
  };
}

/** An observed page URL for an output surface: scheme + host + path, without userinfo,
 *  query or fragment (ticket eebeef31); a non-http(s) target is reduced as a URL in text. */
function safeObsUrl(url: string): string {
  return reduceObsUrl(url);
}

/** Compact observation for feeding back to the model as a tool result. */
export function observationForModel(obs: BrowserObservation): string {
  const parts: string[] = [`ok=${obs.ok}`];
  if (obs.url) parts.push(`url=${sanitizeSingleLineLabel(safeObsUrl(obs.url), 2048)}`);
  // Ticket eebeef31: a driver error can repeat the target URL with its userinfo / query
  // intact — reduce every URL in it before it reaches the model.
  if (obs.error) parts.push(`error=${sanitizeSingleLineLabel(reduceErrorText(obs.error), 1000)}`);
  if (obs.truncated) parts.push('truncated=true');
  if (obs.tabs?.length) {
    parts.push(
      'tabs:\n' +
        obs.tabs
          .slice(0, 16)
          .map((t) => `[${t.index}]${t.active ? '*' : ''} ${sanitizeSingleLineLabel(t.title || '', 300) || '(untitled)'} — ${t.url ? sanitizeSingleLineLabel(safeObsUrl(t.url), 2048) : 'about:blank'}`)
          .join('\n'),
    );
  }
  if (obs.links?.length) {
    parts.push(
      'links:\n' +
        obs.links
          .slice(0, 30)
          .map((l) => `- ${sanitizeSingleLineLabel(l.text || '', 300)} → ${l.href ? sanitizeSingleLineLabel(safeObsUrl(l.href), 2048) : l.href}${(l as { nav?: string }).nav ? ` (navigate: ${(l as { nav?: string }).nav})` : ''}`)
          .join('\n'),
    );
  }
  if (obs.screenshotBase64) parts.push('[screenshot captured]');
  if (obs.content) parts.push('content:\n' + sanitizeExtractedDocumentText(obs.content));
  return parts.join('\n');
}

/**
 * A browser-agent answer is degenerate when it collapses into a repetitive
 * monologue (the model narrating "Let me…" over and over instead of reporting
 * findings — prod session 7be7440a). Heuristic: on non-trivial text, degenerate
 * if any sentence repeats ≥3× or the unique-sentence ratio drops below ~0.5.
 *
 * Ticket e6b16c4e: a text whose repetition carries NO sentence punctuation
 * (the incident: a Chinese slider-CAPTCHA interstitial page — 8k chars of
 *（拖拽）"drag here" filler around empty <div> shells — echoed by the model
 * verbatim into its final answer) previously sailed through: the splitter
 * produced ONE "sentence", and the `sentences.length < 4` early-pass returned
 * non-degenerate. Two hardening legs, both conservative:
 *   1. token-ratio: on long text, split on ALL whitespace and compare unique
 *      tokens to total. A varied report keeps a high ratio; a filler wall is
 *      almost entirely repeats, with or without punctuation.
 *   2. CJK character concentration: a filler wall concentrates its characters
 *      in a handful of glyphs (the incident wall: one glyph = 50% of all CJK
 *      chars); genuine Chinese prose never concentrates (的, the most common
 *      character, is only ~2.5–4.5% of ordinary text). Share, NOT count — an
 *      absolute count false-flags every long genuine answer (的×113 = share
 *      0.040 in a 2,847-char genuine report; reviewer repro, e6b16c4e round 2).
 */
export function isDegenerate(text: string): boolean {
  const t = (text || '').trim();
  if (t.length < 400) return false;
  // Ticket 167ae985: structured markdown formatting (table dividers, repeated
  // table headers like "| Field | Value |", short checklist/field rows like
  // "Status: Not available") naturally repeat across multi-item reports and
  // must not false-trip the prose repetition guard unless they collapse the
  // whole output into a repetitive wall.
  const isMarkdownDivider = (s: string) =>
    /^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(s) || /^[-=*_]{3,}$/.test(s);
  const isStructuredShortRow = (s: string) => {
    if (s.length > 64 || /[.!?]/.test(s)) return false;
    if (/^\|.+\|$/.test(s)) return true;
    if (/^(?:[-*•]\s+(?:\[[ xX]\]\s+)?)?[a-z0-9 _/()#-]{1,32}:\s*[^:\n]{1,40}$/i.test(s)) return true;
    if (/^[-*•]\s+\[[ xX]\]\s+.{1,24}$/.test(s)) return true;
    return false;
  };
  const sentences = t
    .split(/(?<=[.!?])\s+|\n+/)
    .map(s => s.trim().toLowerCase())
    .filter(s => s.length > 8 && !isMarkdownDivider(s));
  if (sentences.length >= 4) {
    const counts = new Map<string, number>();
    const proseCounts = new Map<string, number>();
    let proseTotal = 0;
    for (const s of sentences) {
      counts.set(s, (counts.get(s) || 0) + 1);
      if (!isStructuredShortRow(s)) {
        proseTotal++;
        proseCounts.set(s, (proseCounts.get(s) || 0) + 1);
      }
    }
    // Any non-structured prose sentence repeating ≥3× is a loop collapse.
    if ([...proseCounts.values()].some(n => n >= 3)) return true;
    // A structured short row trips only if it dominates the output (≥40% share
    // and ≥3 repeats), never when repeated across a few cards of a varied report.
    if ([...counts.entries()].some(([s, n]) => isStructuredShortRow(s) && n >= 3 && n / sentences.length >= 0.4)) return true;
    if (proseTotal >= 4) {
      if (proseCounts.size / proseTotal < 0.5) return true;
    } else if (counts.size / sentences.length < 0.3) {
      return true;
    }
  }
  // e6b16c4e leg 1 — punctuation-free filler wall: unique-token ratio over the
  // whole text. Threshold 0.25: the incident wall scored ~0.0002 (essentially
  // one 4-char token repeated thousands of times); a genuine 400+ char report,
  // even terse or list-like, never drops that low.
  const tokens = t.split(/\s+/).filter(Boolean);
  if (tokens.length >= 40) {
    const uniq = new Set(tokens).size;
    if (uniq / tokens.length < 0.25) return true;
  }
  // e6b16c4e leg 2 — CJK character concentration. A wall of the same CJK
  // chars（拖拽）thousands of times) concentrates half its characters in a
  // handful of glyphs; genuine Chinese prose — even repetitive-looking —
  // never concentrates (的, the most common character, sits at ~2.5–4.5% of
  // ordinary text). The threshold is a SHARE, not a count: an absolute count
  // false-flags every long genuine answer (reviewer repro: 的×113 = share
  // 0.040 in a 2,847-char genuine report — a >80-count ceiling would have
  // discarded it). Share > 0.30 with an ≥800-char CJK floor separates the
  // classes by ~7× margin and is magnitude-independent by construction.
  const cjk = (t.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).join('');
  if (cjk.length >= 800) {
    const c = new Map<string, number>();
    for (const ch of cjk) c.set(ch, (c.get(ch) || 0) + 1);
    if (Math.max(...c.values()) / cjk.length > 0.3) return true;
  }
  return false;
}

/**
 * CAPTCHA / human-verification challenge detector (ticket 58cad87c — a local-driver
 * session hit a CAPTCHA on swapcard, kept retrying, and the model degenerated into
 * a thousands-token mixed-language monologue instead of stopping cleanly).
 * Deterministic content sniff over the observation text: known widget markup
 * (reCAPTCHA / hCaptcha / Cloudflare Turnstile / Arkose / GeeTest — present when
 * the read used format="html") or explicit challenge phrasing aimed at the visitor
 * (present in format="text" snapshots of challenge interstitials). The bare word
 * "captcha" is deliberately NOT a signal on its own — an article ABOUT captchas
 * must not trip the guard; only imperative solve/complete phrasing counts.
 */
export function looksLikeCaptcha(text: string): boolean {
  const t = (text || '').slice(0, 50000).toLowerCase();
  if (!t) return false;
  const widgetMarkers = [
    // NOTE: deliberately EXCLUDES the reCAPTCHA v3 loader signals
    // (recaptcha/api.js, www.recaptcha.net, data-sitekey) — v3 is invisible,
    // non-blocking, and loaded site-wide on a large share of the web, so an
    // html read of a fully readable page would false-positive (review F1).
    'g-recaptcha', 'h-captcha', 'hcaptcha.com',
    'cf-turnstile', 'challenges.cloudflare.com', 'arkoselabs', 'funcaptcha',
    'geetest',
  ];
  if (widgetMarkers.some((m) => t.includes(m))) return true;
  const challengePhrases = [
    'verify you are human', 'verify that you are human', 'verify you are not a robot',
    'are you a robot', "i'm not a robot", 'i am not a robot',
    'prove you are human', 'confirm you are human', 'human verification',
    'checking if the site connection is secure', 'checking your browser before accessing',
    'complete the security check', 'security check to access',
    'please complete the captcha', 'complete the captcha', 'solve the captcha',
    'enter the captcha', 'captcha verification',
  ];
  return challengePhrases.some((p) => t.includes(p));
}

export async function runBrowserAgentSession(input: BrowserAgentInput): Promise<BrowserAgentResult> {
  const { userId, message, sendEvent } = input;
  const started = Date.now();
  let connectMs = 0;
  let modelMs = 0;
  let actionMs = 0;
  let stopReason: BrowserAgentStopReason = 'max_steps';

  sendEvent('progress', { message: 'Choosing the right browser for this task…', stage: 'query' });
  // 8fe9429c (reviewer F1): thread the worker's observe-only mode into the ROUTER
  // too — selectBrowserDriver uses it to describe the COMPUTER destination with the
  // observe-only variant (camera, no input), so a read-only worker is never
  // advertised an input-capable destination. The hard dispatch gate in
  // computer-loop.ts remains the enforcement layer; this is the prompt layer.
  const initial = await selectBrowserDriver(userId, message, {
    attach: input.attach === true,
    ...(input.device ? { device: input.device } : {}),
    ...(input.target ? { target: input.target } : {}),
    ...(input.preferredClientId ? { preferredClientId: input.preferredClientId } : {}),
    ...(input.chatId ? { chatId: input.chatId } : {}),
    ...(input.computerInputMode ? { computerInputMode: input.computerInputMode } : {}),
    ...(input.machineTriggered === true ? { machineTriggered: true } : {}),
    // ea3ad8a8: the hosted hardened browser — the per-session context key.
    // Coding sessions scope per session; plain chats scope per chat. Absent
    // (legacy callers) → the router never offers the hosted destination.
    ...(input.sessionKey ? { sessionKey: input.sessionKey } : {}),
  });
  sendEvent('progress', { message: initial.reason, stage: 'browser-route' });
  logger.info(`browser agent: driver=${initial.kind} user=${userId}`);

  // Self-host setup hardening (2026-10-20): the cloud reader is web search's
  // page fetch — on an instance with no search backend (never production) it
  // cannot load anything, so answer honestly now instead of spending a
  // planning call and a dead scrape to find that out.
  if (initial.kind === 'cloud' && webSearchMissingOnInstance()) {
    connectMs = Date.now() - started;
    const note = 'browser_task cannot run on this Digby instance: no Mac is paired, the hosted browser service is off, and the cloud page reader needs web search, which is not set up here. An admin enables web search (or the browser service) under Account → Admin → Setup; a paired Mac is the other way to browse.';
    sendEvent('progress', { message: note, stage: 'browser-route' });
    return {
      finalResponse: note,
      elapsed: Date.now() - started,
      title: null,
      driverUsed: 'cloud',
      driverReason: initial.reason,
      localBrowserStatus: initial.localStatus,
      steps: 0,
      stageTiming: { connectMs, modelMs: 0, actionMs: 0, totalSteps: 0, stopReason: 'unavailable' },
    } as BrowserAgentResult;
  }

  // COMPUTER handoff (2026-09-09): the router judged that this task needs the
  // user's REAL desktop (their everyday browser's logins, an installed app,
  // their screen) — run the computer agent instead of a browser driver. Its
  // frames ride the same sendEvent (computer-observation → the panel's
  // driver:'computer' view); its final answer is streamed by the computer loop
  // itself, so no streamFinal here.
  if (initial.kind === 'computer') {
    connectMs = Date.now() - started;
    const computerT0 = Date.now();
    const { runComputerAgentSession } = await import('../computer-agent/computer-loop');
    const r = await runComputerAgentSession({
      userId,
      chatId: input.chatId,
      message,
      sendEvent,
      // Multi-Mac: the explicit device target carries into the computer handoff.
      ...(input.device ? { device: input.device } : {}),
      // 8fe9429c: a read-only worker's browser_task runs the COMPUTER
      // destination camera-only — the incident's sub-agent reached the user's
      // real desktop (and quit Terminal) through exactly this handoff.
      ...(input.computerInputMode ? { inputMode: input.computerInputMode } : {}),
      // cu-diag fix #6: machine-run provenance + holder label for the
      // owner-presence gate and the use-lock holder record.
      ...(input.machineTriggered === true ? { machineTriggered: true } : {}),
      ...(input.holder ? { holder: input.holder } : {}),
      // A desktop task needs more steps than a bounded web read; keep the caller's
      // ceiling as a floor, not a cap.
      maxSteps: input.maxSteps ? Math.max(input.maxSteps, 10) : undefined,
      deadlineMs: input.deadlineMs ? Math.max(input.deadlineMs, 240000) : undefined,
    });
    const computerActionMs = Date.now() - computerT0;
    return {
      // The same length bound as every other return path of this session (c9493f91).
      finalResponse: clampBrowserReport(r.finalResponse),
      elapsed: Date.now() - started,
      title: null,
      driverUsed: 'computer',
      driverReason: initial.reason,
      localBrowserStatus: initial.localStatus,
      capabilityNotice: r.capabilityNotice,
      steps: r.steps,
      ...(r.device ? { device: r.device } : {}),
      ...(r.observeOnly ? { computerObserveOnly: true } : {}),
      // Ticket a544f308: the handoff forwards the computer run's typed platform
      // so the CALLER's screenshot caption names the machine that was actually
      // driven. Dropping it here is what made a Windows capture render
      // "Final screen · Your Mac" — the parent defect (2d461d80) fixed one path
      // over and this handoff silently reintroduced it.
      ...(r.platform ? { computerPlatform: r.platform } : {}),
      stageTiming: {
        connectMs,
        modelMs: 0,
        actionMs: computerActionMs,
        totalSteps: r.steps,
        stopReason: 'computer_handoff',
      },
    };
  }

  let selection: BrowserDriverSelection = initial;
  let driver = selection.driver;

  // Ticket c8c54edb — per-run tab ownership in the hosted browser. The hosted
  // context key is the USER's (`user:<id>`: one saved login across chats is the
  // feature), so every browser_task of that user — and each parallel worker of
  // one run — shares ONE Chromium context. The driver now claims a tab of its
  // own and pins every action to it by the service's stable tab id; the id is
  // mirrored here so the run record (takeover input, relayed frames, the live
  // stream) follows the RUN's tab, never whichever page is active in the
  // shared context.
  let runTabId: string | null = null;
  // Review round 11 (main product line): a link reference belongs to THIS run — the scope every
  // reference is made and resolved under (userId + runId).
  let linkScope: string | null = null;
  const bindHosted = (d: BrowserDriver): BrowserDriver => {
    if (!input.sessionKey || !(d instanceof HostedBrowserDriver)) return d;
    const bound = new HostedBrowserDriver(input.sessionKey, {
      onTabChange: (id) => {
        runTabId = id;
        void updateRunTab();
      },
    });
    // a getter: the driver is bound before the run id exists, and every read sees the run's scope
    Object.defineProperty(bound, 'linkScope', { get: () => linkScope, enumerable: true });
    return bound;
  };
  driver = bindHosted(driver);
  if (driver !== selection.driver) selection = { ...selection, driver };

  /** Production rule on the AGT-4 port: a machine-triggered run (schedule /
   *  hook / agent wake) has nobody to answer a sign-in form, a saved-login card
   *  or a takeover offer — credential-flow.ts types only a saved login the user
   *  allowed for unattended runs, and the bot-wall takeover offer is skipped. */
  const unattended = input.unattended === true || input.machineTriggered === true;
  // G18: attended interactive runs allow up to 16 steps / 240s; unattended
  // machine-triggered runs remain strictly capped at 8 steps / 120s (ticket b887f84b).
  const budget = resolveBrowserTaskBudget({
    machineTriggered: unattended,
    requestedMaxSteps: input.maxSteps,
  });
  const maxSteps = budget.maxSteps;
  const effectiveDeadlineMs = unattended
    ? (typeof input.deadlineMs === 'number' && Number.isFinite(input.deadlineMs) && input.deadlineMs > 0
      ? Math.min(input.deadlineMs, budget.deadlineMs)
      : budget.deadlineMs)
    : (typeof input.deadlineMs === 'number' && Number.isFinite(input.deadlineMs) && input.deadlineMs > 0
      ? input.deadlineMs
      : null);
  let deadlineAt = effectiveDeadlineMs !== null ? started + effectiveDeadlineMs : null;

  // feedback c3c06260: when CDP is disabled by config we KNOW cloud interaction
  // is impossible before the first step — but pin the read-only ceiling into the
  // system prompt ONLY when no local Mac fallback exists (one cheap probe, the
  // same gate as the mid-loop escape hatch). With a fallback available the model
  // must stay free to attempt interaction so the refusal can trigger the
  // cloud→local re-route (b346ce80).
  let readOnlyCeiling = false;
  if (selection.kind === 'cloud' && driver.interactionCapability?.() === 'disabled-by-config') {
    readOnlyCeiling = (await selectLocalFallbackDriver(userId, ...(input.sessionKey ? [{ sessionKey: input.sessionKey }] : [])).catch(() => null)) === null;
  }

  const initialClientPlatform = typeof driver.clientPlatform === 'function'
    ? driver.clientPlatform()
    : 'mac';
  // Ticket c9493f91: the sub-agent is TOLD the time (harness clock, UTC) and that the
  // harness stamps every page load — the incident's trigger was a task asking for
  // "the local time of each load", which sent the agent to a time site and into a stall.
  const modelMessage = withHarnessClock(message, new Date(started).toISOString());
  const messages: GlmMessage[] = [
    { role: 'system', content: buildSystemPrompt(selection.kind, readOnlyCeiling, input.attach === true, budget.attended, initialClientPlatform, maxSteps) },
    { role: 'user', content: modelMessage },
  ];

  // ── AGT-4 run state ──────────────────────────────────────────────────────
  // All of it is inert for a run that never meets a login wall, a takeover or
  // a bot wall on a cloud browser: no store write, no extra tool, no scrubbing.
  const runId = newRunId();
  linkScope = `run:${userId}:${runId}`;
  const runChatId = chatIdFromSessionKey(input.sessionKey) ?? (input.chatId || null);
  /** Values this run typed into a page — the scrubber's exact-match set. */
  const knownValues = new Set<string>();
  const scrub = (t: string): string => (knownValues.size && typeof t === 'string' ? scrubCredentialText(t, knownValues) : t);
  const takeoverCapableNow = () => driver.takeoverCapable?.() === true;
  /** Frames of a takeover-capable session carry the run id the takeover endpoints need. */
  const stamp = (): Record<string, unknown> => (takeoverCapableNow() ? { runId, takeover: { capable: true } } : {});
  let runRegistered = false;
  const ensureRegistered = async (): Promise<void> => {
    const rec: BrowserRunRecord = {
      runId,
      userId,
      chatId: runChatId,
      sessionKey: selection.kind === 'hosted' ? (input.sessionKey ?? null) : null,
      tabId: selection.kind === 'hosted' ? runTabId : null,
      driver: selection.kind,
      takeoverCapable: takeoverCapableNow(),
      startedAt: started,
      ownerInstanceId: PROCESS_INSTANCE_ID,
    };
    await putBrowserRun(rec);
    runRegistered = true;
  };
  /** c8c54edb — keep the run record's tab id current once the driver claims or
   *  switches tabs (takeover reads the record, possibly from another box). */
  // After a takeover the run continues in the tab the RECORD names: the user
  // may have switched or closed tabs in the tab bar, which rewrites it. The
  // hosted driver follows that choice.
  const syncRunTabAfterTakeover = async (): Promise<void> => {
    try {
      const cur = await getBrowserRun(runId);
      const id = cur?.tabId ?? null;
      if (id === runTabId) return;
      runTabId = id;
      if (typeof (driver as any).adoptTab === 'function') (driver as any).adoptTab(id);
    } catch { /* best-effort */ }
  };

  const updateRunTab = async (): Promise<void> => {
    if (!runRegistered) return;
    const cur = await getBrowserRun(runId).catch(() => null);
    if (!cur || cur.tabId === runTabId) return;
    await putBrowserRun({ ...cur, tabId: runTabId }).catch(() => {});
  };
  let lastUrl: string | undefined;
  const hostFromUrl = (raw?: string): string => {
    if (!raw) return 'Digby Browser';
    try { return new URL(raw).hostname.replace(/^www\./, '') || 'Digby Browser'; } catch { return 'Digby Browser'; }
  };
  const notifyLiveActivity = async (
    event: 'update' | 'end',
    status: string,
    opts?: { step?: number; url?: string },
  ): Promise<void> => {
    try {
      const token = await getBrowserLiveActivityToken(userId, runId);
      if (!token) return;
      const pushMod = await import('../push/push.service') as {
        sendApnsLiveActivityUpdate?: (token: string, payload: Record<string, unknown>) => Promise<void>;
      };
      if (typeof pushMod.sendApnsLiveActivityUpdate !== 'function') return;
      await pushMod.sendApnsLiveActivityUpdate(token, {
        event,
        contentState: {
          domain: hostFromUrl(opts?.url ?? lastUrl),
          status: status.slice(0, 80),
          step: opts?.step ?? 0,
          needsTakeover: false,
        },
      });
      if (event === 'end') {
        await clearBrowserLiveActivityToken(userId, runId);
      }
    } catch { /* best-effort Live Activity push */ }
  };
  const emitLiveFrame = async (url?: string): Promise<void> => {
    if (input.liveView === false || typeof driver.liveView !== 'function') return;
    const lv = reduceObsUrls(await driver.liveView().catch(() => null));
    if (lv?.screenshotBase64) {
      sendEvent('browser-observation', {
        action: 'screenshot', ok: true, live: true, url: ((u) => (u === undefined ? undefined : scrub(safeObsUrl(u))))(lv.url || url || lastUrl),
        driver: selection.kind, screenshotBase64: lv.screenshotBase64, mime: lv.mime,
        ...(lv.tabs ? { tabs: lv.tabs } : {}),
        ...stamp(),
      });
    }
  };
  const takeoverCtx = (): TakeoverRunContext => ({
    syncTab: syncRunTabAfterTakeover,
    runId, userId, driver, driverKind: selection.kind,
    sessionKey: selection.kind === 'hosted' ? (input.sessionKey ?? null) : null,
    tabId: selection.kind === 'hosted' ? () => runTabId : undefined,
    sendEvent, scrub, emitLiveFrame,
  });
  if (takeoverCapableNow()) {
    await ensureRegistered().catch((e: any) => logger.warn(`browser agent: run record not written (takeover unavailable this run): ${e?.message || e}`));
  }
  if (selection.kind === 'desktop' && typeof (driver as any).setBanner === 'function') {
    void (driver as any).setBanner('driving', { runId }).catch(() => {});
  }
  connectMs = Date.now() - started;

  let finalText = '';
  let steps = 0;
  // Ticket c9493f91: page loads as the HARNESS saw them (navigate actions), each
  // stamped with the harness clock — returned with the result so the caller never
  // needs the sub-agent to look a load's time up.
  const pageLoads: BrowserPageLoad[] = [];
  // Ticket ccd634fb: did the session END on the model's own answer (done / a plain final turn), and
  // did that done flag a part of the task needing interaction? Read by the capability banner below.
  // cbcaeca0: true while a plan-only turn has been withheld and the wrap-up has not yet
  // produced its report — read at the wrap-up below and at the capability check.
  let withheldTurn = false;
  let answeredByModel = false;
  // cbcaeca0: set when a plan-only turn was withheld and the wrap-up then produced
  // a usable report (see the capability check at the end of the run).
  let withheldTurnThenAnswered = false;
  let doneNeedsInteraction = false;
  let fallbackUsed = false; // one cloud→local re-route per session (b346ce80)
  let degenerateTurns = 0; // consecutive degenerate turn-content strikes (58cad87c)
  let reasoningLeakTurns = 0; // separate consecutive reasoning-leak strikes (167ae985)
  let captchaStrikes = 0;  // consecutive CAPTCHA-detected observations (58cad87c)
  let sidebarUnresponsiveStrikes = 0; // consecutive desktop dispatch timeouts (bb89fe35)
  const sidebarRecoveryState = { restartUsed: false }; // one sidebar web-view restart per session (14e25b25)
  let sidebarPreflightDone = false; // c8c54edb: one sidebar health check before the first action
  let botWallHandled = false; // AGT-4: one blocked-site fallback / takeover offer per session
  let confirmStopHits = 0; // G18: hard stop-at-confirm pre-flight hits
  let lastConfirmBlock: ReturnType<typeof detectFinalConfirmAction> = null;
  let deadlineHit = false;
  let emptyContentBreak = false;
  let modelTimeoutBreak = false;
  let stepTimeoutRetryUsed = false;
  // Ticket c9493f91: true once a reasoning-style output was withheld — the wrap-up
  // then owes a REPORT, and if it fails too the caller gets the structured stall report.
  let reasoningWithheld = false;
  /** 4258335e: which local browser ACTUALLY drove (the agent stamps every
   *  observation) — the disclosure branches on this, never on the request. */
  let localMode: 'digby-profile' | 'attached' | undefined;

  /** AGT-4: time spent waiting on the user (a form, a confirm card, a takeover)
   *  does not count against the run's wall-clock budget. */
  const extendDeadline = (ms: number) => { if (deadlineAt !== null && ms > 0) deadlineAt += ms; };
  const credentialCtx = (): CredentialRunContext => ({
    runId, userId, chatId: runChatId, driver, driverKind: selection.kind, sendEvent, knownValues,
    currentUrl: () => lastUrl, ensureRegistered, onUserWait: extendDeadline, emitLiveFrame,
    ...(unattended ? { unattended: true } : {}),
    ...(takeoverCapableNow() ? {
      offerSignInTakeover: async () => {
        await ensureRegistered().catch(() => {});
        const waitStart = Date.now();
        const t = await offerTakeoverAndWait(takeoverCtx(), 'sign_in', TAKEOVER_OFFER_MS);
        extendDeadline(Date.now() - waitStart);
        if (t?.url) lastUrl = t.url;
        return t ? { note: t.note, ...(t.url ? { url: t.url } : {}) } : null;
      },
    } : {}),
  });

  try {
    for (let step = 0; step < maxSteps; step++) {
      // AGT-4: a takeover the owner requested pauses the run HERE, between
      // turns (never mid-batch, so the tool-call history stays well formed).
      if (takeoverCapableNow()) {
        const t = await runPendingTakeover(takeoverCtx());
        if (t) await syncRunTabAfterTakeover();
        if (t) {
          extendDeadline(t.pausedMs);
          if (t.url) lastUrl = t.url;
          messages.push({ role: 'user', content: t.note });
        }
      }
      const hitDeadline = deadlineAt !== null && Date.now() >= deadlineAt;
      if (hitDeadline) deadlineHit = true;
      const onLastStep = step === maxSteps - 1 || hitDeadline;
      const baseTools = buildToolSchemaForDriver(driver);
      const extraTools = [
        ...(driver.credentialFillCapable?.() === true ? [REQUEST_CREDENTIALS_TOOL] : []),
        ...(takeoverCapableNow() ? [REQUEST_TAKEOVER_TOOL] : []),
      ];
      const stepTools = onLastStep ? undefined : (extraTools.length ? [...baseTools, ...extraTools] : baseTools);
      const modelT0 = Date.now();
      let turn: Awaited<ReturnType<typeof glmChat>>;
      // Wave B111 + ticket 167ae985: immediately after a degenerate or reasoning-leak
      // strike, step the recovery turn down to 'low' reasoningEffort AND tighten
      // maxTokens/temperature so open-weight endpoints that ignore reasoning_effort
      // still recover cleanly instead of burning 16k tokens into strike 2.
      const recoveringFromStrike = degenerateTurns >= 1 || reasoningLeakTurns >= 1;
      const stepEffort = recoveringFromStrike ? 'low' : 'high';
      const stepMaxTokens = recoveringFromStrike ? 4096 : 16384;
      const stepTemperature = recoveringFromStrike ? 0.2 : 0.5;
      try {
        turn = await glmChat({
          messages,
          // On the final allowed step, drop tools so the model must produce an answer.
          // AGT-4: request_credentials + request_takeover only where the hosted driver supports them.
          tools: stepTools,
          toolChoice: 'auto',
          reasoningEffort: stepEffort,
          maxTokens: stepMaxTokens,
          temperature: stepTemperature,
          timeout: 150000,
        });
        modelMs += Date.now() - modelT0;
      } catch (stepErr) {
        modelMs += Date.now() - modelT0;
        if (!isBrowserModelTimeoutError(stepErr)) throw stepErr;
        // Ticket 0e7eae65 + 3211a380: when step 0 times out with ZERO gathered
        // browser work, fail fast with a single model call (never retry against
        // a degraded upstream). Mid-run timeouts AFTER browser actions/page loads
        // already succeeded retry once at reasoningEffort="low" and fall back to
        // wrap-up / deterministic summary so completed work is never discarded.
        const hasProgress = steps > 0 || pageLoads.length > 0;
        if (!hasProgress) throw stepErr;
        const remainingMs = deadlineAt !== null ? deadlineAt - Date.now() : 90_000;
        let recovered: Awaited<ReturnType<typeof glmChat>> | null = null;
        if (!stepTimeoutRetryUsed && !onLastStep && remainingMs > 30_000) {
          stepTimeoutRetryUsed = true;
          logger.info(`browser agent: step ${step + 1} model turn timed out — retrying once with reasoningEffort="low"`);
          sendEvent('progress', { message: 'Browser model timed out on this step — retrying faster…', stage: 'browsing' });
          const retryT0 = Date.now();
          try {
            recovered = await glmChat({
              messages,
              tools: stepTools,
              toolChoice: 'auto',
              reasoningEffort: 'low',
              maxTokens: 16384,
              temperature: 0.5,
              timeout: Math.min(90_000, Math.max(30_000, remainingMs)),
            });
            modelMs += Date.now() - retryT0;
          } catch (retryErr) {
            modelMs += Date.now() - retryT0;
            if (!isBrowserModelTimeoutError(retryErr)) throw retryErr;
          }
        }
        if (recovered) {
          turn = recovered;
        } else {
          logger.info(`browser agent: step ${step + 1} model turn timed out after ${steps} step(s) — wrapping up accumulated observations`);
          sendEvent('progress', { message: 'Browser model timed out — summarizing what was gathered so far…', stage: 'browsing' });
          modelTimeoutBreak = true;
          deadlineHit = true;
          stopReason = 'deadline';
          break;
        }
      }

      const toolCalls = turn.tool_calls || [];

      // ticket 58cad87c — mid-loop degeneration guard. The final-answer
      // isDegenerate check (after the loop) fires only at the end; a model whose
      // turn content has ALREADY collapsed into a repetitive monologue burns up to
      // maxTokens every step, and feeding that garbage back as the assistant turn
      // compounds the collapse (the 7be7440a lesson below). Detect it per turn:
      // sanitize degenerate content out of history, and hand off to the wrap-up
      // after two consecutive degenerate turns (the first may still carry valid
      // tool calls worth executing).
      let turnText = stripThink(turn.content) || '';
      const turnDegenerate = isDegenerate(turnText);
      // Ticket c9493f91 + 167ae985: reasoning-style turn content (planning the next
      // tool call, self-correcting, tick filler) is sanitized out of history on its
      // OWN counter (reasoningLeakTurns) so a benign reasoning turn never promotes
      // the first genuine repetition to strike 2 (logger.warn). The warn fires only
      // on a sustained degenerate collapse (degenerateTurns ≥ 2).
      const turnLeak = turnDegenerate ? null : looksLikeReasoningLeak(turnText, 'turn');
      if (turnDegenerate) {
        degenerateTurns++;
        reasoningLeakTurns = 0;
        // Ticket 167ae985 (reopened 2026-12-16): a strike-1 catch the guard recovers
        // from is routine (12 rows in 24 h, every one `strike 1`); it is logged at info
        // like the reasoning-leak line. The warn level is reserved for a SUSTAINED
        // collapse (strike ≥ 2 hands off to the wrap-up) — that is the browser-model
        // regression signal the log-signal sweep should keep filing.
        const degenerateLine = `browser agent: degenerate turn content (${turnText.length} chars, strike ${degenerateTurns}) — sanitizing history`;
        if (degenerateTurns >= 2) logger.warn(degenerateLine);
        else logger.info(degenerateLine);
      } else if (turnLeak!.leak) {
        degenerateTurns = 0;
        reasoningLeakTurns++;
        logger.info(`browser agent: reasoning-style turn content sanitised out of history (${turnText.length} chars, strike ${reasoningLeakTurns})`);
        turnText = '';
      } else {
        degenerateTurns = 0;
        reasoningLeakTurns = 0;
      }

      // No tool calls → the model's content IS the final answer.
      if (!toolCalls.length) {
        // .trim(): whitespace-only content is as answer-less as empty content
        // (review N2) — route it to the wrap-up rather than returning a blank
        // finalResponse.
        const answer = stripThink(turn.content).trim();
        // Ticket cbcaeca0: a turn with no tool calls is only the final answer when it
        // READS as one. A model that forgets to emit the tool call writes just the
        // sentence that would have preceded it ("The extract is getting truncated before
        // the footer. Let me target just the footer bar precisely.") — 7 of 8 browser_task
        // calls in an unattended research run came back as exactly that. A short
        // plan-only / cut-off turn is not a report: fall through to the wrap-up, which
        // re-asks over the accumulated observation history.
        const unfinished = answer ? looksLikeUnfinishedTurn(answer).unfinished : false;
        if (answer && !unfinished) {
          finalText = answer;
          answeredByModel = true;
          stopReason = confirmStopHits > 0
            ? 'confirm_handoff'
            : hitDeadline
              ? 'deadline'
              : step === maxSteps - 1
                ? 'max_steps'
                : 'model_answer';
          break;
        }
        // feedback fcc28eba: NEVER fall back to reasoning_content here. An
        // empty-content turn (a think-only payload, provider truncation, or a
        // null content on the forced no-tools final step) means the model had
        // no answer ready — its reasoning_content is the chain-of-thought
        // narrating the tool calls it WOULD run next ("get_tabs…, then
        // get_content snapshot on swapfile.com…"), which is exactly the
        // "trace head, no page data, no final report" payload the calling chat
        // agent received on local-driver runs. Break with finalText unchanged:
        // the wrap-up below re-asks over the accumulated observation history
        // (which holds the REAL page content from every executed step) and
        // writes the report from that.
        // fcc28eba (above) routes an EMPTY no-tool-call turn to the wrap-up; cbcaeca0
        // routes a plan-only one there too. Either way finalText stays unset and the
        // wrap-up composes the report from the observations. The stop reason keeps
        // saying WHY the loop ended (budget / wrap-up). A withheld plan-only turn is
        // added to the sub-agent's history below so the wrap-up sees what it was doing.
        emptyContentBreak = true;
        stopReason = confirmStopHits > 0
          ? 'confirm_handoff'
          : hitDeadline
            ? 'deadline'
            : step === maxSteps - 1
              ? 'max_steps'
              : 'wrap_up';
        if (unfinished) {
          // The withheld note stays in the sub-agent's own history: it is what it
          // was doing when it stopped, and the wrap-up re-asks over that history.
          messages.push({ role: 'assistant', content: answer, tool_calls: [] });
          withheldTurn = true;
          // info, not warn: the warn literal below is the fcc28eba fingerprint and the
          // log-signal sweep files warn-level families — this is a new, expected route.
          logger.info(`browser agent: withheld an unfinished turn (${answer.length} chars) — routing to wrap-up instead of returning narration (cbcaeca0)`);
        } else {
          logger.warn('browser agent: empty-content turn with no tool calls — routing to wrap-up instead of surfacing reasoning_content');
        }
        break;
      }

      // Record the assistant turn (with its tool_calls) before appending results.
      // Strip the <think> block: feeding GLM its own raw reasoning back each turn
      // was a driver of the degenerate 'Let me…' monologue (prod session 7be7440a).
      // Same rationale, one level up (58cad87c): a turn whose content is ALREADY
      // degenerate enters history as empty content — the tool_calls still execute,
      // but the garbage never rides the context to compound the next turn.
      messages.push({ role: 'assistant', content: degenerateTurns > 0 ? '' : turnText, tool_calls: toolCalls });

      let terminal = false;
      // cbcaeca0: a withheld `done` ends the turn too — but only AFTER its sibling calls
      // in this turn are answered (the loop continues past it below).
      let withheldDone = false;
      // …unless a sibling re-routed the session and RESET the history (cloud → local
      // fallback, bot-wall fallback): then the old observations are gone, and ending the
      // turn here would hand the wrap-up a history with nothing in it. The model re-plans
      // on the new driver instead (independent review of head 200f7423, D4).
      let batchHistoryReset = false;
      let confirmBlockedInBatch = false;
      for (const tc of toolCalls) {
        let args: any = {};
        try { args = JSON.parse(tc.function.arguments || '{}'); } catch { /* tolerate */ }
        const name = tc.function.name;
        steps++;

        if (name === 'done') {
          const doneMsg = String(args?.message || '').trim();
          // Ticket cbcaeca0: `done` is the documented completion tool, and its message is
          // taken as the report WITHOUT a further model turn — so an unfinished message
          // here reaches the caller directly. A sub-agent that narrates inside `done`
          // ("The extract is getting truncated before the footer. Let me target just the
          // footer bar precisely.") did not finish: withhold it and let the loop run the
          // wrap-up, which re-asks over the observation history. Guarded AFTER the
          // turn is recorded, so the history is well formed either way.
          // The loop CONTINUES past this call (it does not break): a provider rejects an
          // assistant tool_call that has no tool message (HTTP 400), so the sibling calls
          // that follow in this turn run and get their tool messages (conductor review
          // round 3, blocker 2). The turn still ends after the batch — unless a sibling
          // re-routed the session and reset the history (see batchHistoryReset). Known
          // residual, pre-existing and NOT covered here: the mobile-background switch
          // breaks mid-batch with later siblings unanswered.
          if (doneMsg && looksLikeUnfinishedTurn(doneMsg).unfinished) {
            withheldTurn = true;
            withheldDone = true;
            finalText = '';
            answeredByModel = false;
            stopReason = step === maxSteps - 1 ? 'max_steps' : 'wrap_up';
            logger.info(`browser agent: withheld an unfinished done message (${doneMsg.length} chars) — routing to wrap-up instead of returning narration (cbcaeca0)`);
            messages.push({ role: 'tool', tool_call_id: tc.id, content: 'That message announced a next step but carried no findings. Report what you actually read — concrete values and quotes for each requested item — or state plainly what could not be read.' });
            continue;
          }
          finalText = doneMsg || finalText;
          answeredByModel = !!finalText;
          if (args?.needs_interaction === true || String(args?.needs_interaction).toLowerCase() === 'true') doneNeedsInteraction = true;
          stopReason = confirmStopHits > 0 ? 'confirm_handoff' : 'done';
          terminal = true;
          messages.push({ role: 'tool', tool_call_id: tc.id, content: 'ok' });
          continue;
        }
        if (name === 'ask_user') {
          const q = String(args?.message || 'Could you clarify what you’d like me to do?').trim();
          sendEvent('ask_user', { message: q });
          // UI Phase 6b: the local Mac browser runs HEADLESS by default — the
          // model asking the user to intervene (login/2FA) implies they need to
          // SEE the page, so pop the window out on their Mac. Best-effort and
          // strictly additive: the driver resolves false on any failure (old
          // agent, env-forced headless, no live page) and the session ends with
          // the question either way. Ordered before driver.close() so the agent
          // processes pop_out first and leaves the popped-out window open.
          if (selection.kind === 'local' && typeof driver.popOutHeaded === 'function') {
            const popT0 = Date.now();
            const popped = await driver.popOutHeaded().catch(() => false);
            actionMs += Date.now() - popT0;
            if (popped) {
              sendEvent('progress', { message: 'Opened the browser window on your Mac so you can take over.', stage: 'browsing' });
            }
          }
          finalText = q;
          answeredByModel = false; // a question back is not a finished task
          stopReason = 'ask_user';
          terminal = true;
          messages.push({ role: 'tool', tool_call_id: tc.id, content: 'asked user' });
          continue;
        }

        if (name === 'request_credentials') {
          if (driver.credentialFillCapable?.() !== true) {
            messages.push({ role: 'tool', tool_call_id: tc.id, content: 'request_credentials is not available on this browser — use ask_user for a login the user must do themselves.' });
            continue;
          }
          const credResult = await handleRequestCredentials(credentialCtx(), args);
          messages.push({ role: 'tool', tool_call_id: tc.id, content: credResult });
          continue;
        }

        if (name === 'request_takeover') {
          if (!takeoverCapableNow()) {
            messages.push({ role: 'tool', tool_call_id: tc.id, content: 'request_takeover is not available on this browser — use ask_user instead.' });
            continue;
          }
          if (unattended) {
            messages.push({ role: 'tool', tool_call_id: tc.id, content: 'Cannot hand over the browser during an unattended run (no user is watching). Report what is blocking the task in done.' });
            continue;
          }
          const reason = String(args?.reason || 'Sign in or complete the required step in the browser.').trim().slice(0, 300);
          await ensureRegistered().catch(() => {});
          await emitLiveFrame(lastUrl).catch(() => {});
          sendEvent('progress', {
            message: selection.kind === 'desktop'
              ? `${reason} Interact directly in your Digby macOS sidebar browser, then click "Hand back".`
              : `${reason} Open the Browser panel and click "Take over" — Digby is waiting.`,
            stage: 'browsing',
          });
          const t = await offerTakeoverAndWait(takeoverCtx(), reason, TAKEOVER_OFFER_MS);
          if (t) await syncRunTabAfterTakeover();
          if (t) {
            extendDeadline(t.pausedMs);
            if (t.url) lastUrl = t.url;
            messages.push({ role: 'tool', tool_call_id: tc.id, content: t.note });
          } else {
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: 'The user did not take over the browser within the wait window. Call done and explain that they can open the Cloud Browser in the sidebar anytime to finish signing in, then ask again.',
            });
          }
          continue;
        }

        // Ticket 14e25b25 (adversarial review F-1): only schema actions reach a
        // driver — the union's internal members (ping/restart) and anything
        // hallucinated die here as a tool error.
        const isAllowedAction =
          MODEL_TOOL_ACTIONS.has(name) ||
          (driver.multiTabCapable?.() === true && MULTI_TAB_TOOL_ACTIONS.has(name));
        if (!isAllowedAction) {
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: `Unsupported browser action: ${name}. Use only the provided browser tools.`,
          });
          continue;
        }

        const action = toAction(name, args, (driver as { linkScope?: string | null }).linkScope ?? linkScope);

        // Ticket b887f84b: the `upload` action carries NO bytes from the model —
        // resolve the named source here (owner-scoped) and refuse the action
        // with a plain reason before any driver sees it.
        if (action.name === 'upload') {
          if (driver.uploadCapable?.() !== true) {
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: `Upload is not supported on ${driver.kind === 'desktop' ? 'the sidebar browser' : driver.kind === 'local' ? 'the local browser profile' : 'this browser driver'}. Do NOT try workarounds (drag-and-drop, clipboard, typing a path, Ctrl+S). Call done and state plainly that attaching a file needs Digby's hosted browser (target "in_app").`,
            });
            continue;
          }
          const { resolveUploadSource } = await import('./upload-source');
          const resolvedUp = await resolveUploadSource(action, userId, await makeUploadResolverDeps());
          if (!resolvedUp.ok) {
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: `Upload failed: ${resolvedUp.error} (${resolvedUp.code}). This is a missing source, not a page error — do not retry with workarounds; if the file genuinely exists, name its id or url and try once more, otherwise call done and say the file could not be attached.`,
            });
            continue;
          }
          action.uploadFile = { name: resolvedUp.name, mimeType: resolvedUp.mimeType, dataBase64: resolvedUp.dataBase64 };
        }

        // Ticket 3676aa63: the `download` action fetches a URL's raw bytes
        // with the session's own cookies (no page JS). Only drivers that
        // implement it accept the action — the rest get a plain refusal so
        // the model does not improvise (clicked Download / Ctrl+S / print).
        if (action.name === 'download' && driver.downloadCapable?.() !== true) {
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: `Saving a file is not supported on ${driver.kind === 'local' ? 'the local browser profile' : driver.kind === 'cloud' ? 'the cloud browser' : 'this browser driver'}. Do NOT try workarounds (clicking Download, Ctrl+S, printing). Call done and state plainly that saving the file needs Digby's hosted browser (target "in_app") or the in-app sidebar browser.`,
          });
          continue;
        }

        // G18: deterministic stop-at-confirm pre-flight guard. Never click final
        // payment, order placement, booking confirmation, or irreversible
        // account-change buttons autonomously — leave the browser parked on the
        // exact review screen and hand off cleanly to the user.
        // Once ANY turn has hit a final confirm gate (confirmStopHits >= 1),
        // refuse ALL subsequent state-changing actions across the rest of the
        // run regardless of label/selector rewording so the model cannot bypass
        // the text detector on a follow-up turn.
        if (confirmBlockedInBatch && STATE_CHANGING_ACTIONS.has(action.name)) {
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: 'Skipped — session paused before final confirmation. Call done with the live page URL, summary, and handoff instructions.',
          });
          continue;
        }
        const detectedConfirm = detectFinalConfirmAction(action);
        const confirmBlock: ReturnType<typeof detectFinalConfirmAction> = detectedConfirm
          ?? (confirmStopHits >= 1 && STATE_CHANGING_ACTIONS.has(action.name)
            ? (lastConfirmBlock ?? { blocked: true as const, label: action.element || action.selector || action.name, category: 'irreversible_account' as const })
            : null);
        if (confirmBlock) {
          confirmStopHits++;
          lastConfirmBlock = confirmBlock;
          confirmBlockedInBatch = true;
          const pageRef = lastUrl ? scrub(lastUrl) : 'the current page';
          logger.info(`browser agent: stop-at-confirm guard blocked "${confirmBlock.label}" (${confirmBlock.category}) at ${pageRef} (hit ${confirmStopHits})`);
          sendEvent('progress', {
            message: `Paused before "${confirmBlock.label}" — ready for your review and confirmation.`,
            stage: 'browsing',
          });
          sendEvent('browser-observation', {
            action: action.name,
            ok: false,
            url: lastUrl === undefined ? undefined : scrub(lastUrl),
            driver: selection.kind,
            preview: `Stopped before final confirmation ("${confirmBlock.label}") — awaiting user confirmation.`,
            reasoning: action.reasoning,
            ...stamp(),
          });
          const lvT0 = Date.now();
          await emitLiveFrame(lastUrl).catch(() => {});
          actionMs += Date.now() - lvT0;
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content:
              `STOPPED_AT_CONFIRM: Blocked clicking "${confirmBlock.label}" (${confirmBlock.category}) — never click final payment, order placement, booking confirmation, or irreversible account-change buttons autonomously. ` +
              `The browser is parked on ${pageRef}. ` +
              'Call done NOW with a clear human-confirmation / takeover handoff containing: (1) the live page URL, (2) a concise summary of selected items, date/time, quantities, total price, or pending change, and (3) a brief note that the browser is ready for the user to review and complete the final step.',
          });
          if (confirmStopHits >= 2) {
            finalText = buildStopAtConfirmHandoff({
              label: confirmBlock.label,
              category: confirmBlock.category,
              url: lastUrl ? scrub(lastUrl) : undefined,
            });
            stopReason = 'confirm_handoff';
            terminal = true;
          }
          continue;
        }

        // Always surface a human-readable progress line (the existing UI renders
        // these), plus the richer transparency events for a future browser UI.
        // b887f84b: an upload's reasoning may quote its signed source URL — it is
        // never emitted on any of the four transparency paths below.
        const emitReasoning = action.name === 'upload' ? undefined : action.reasoning;
        const stepLabel = scrub(actionLabel(action));
        sendEvent('progress', { message: stepLabel, stage: 'browsing' });
        // b887f84b: an upload source URL is never echoed raw (query may hold a signature).
        const activityUrl = action.name === 'upload' ? undefined : (action.url ? reduceObsUrl(action.url) : lastUrl);
        void notifyLiveActivity('update', stepLabel, { step: steps, url: activityUrl ? scrub(activityUrl) : undefined });
        if (STATE_CHANGING_ACTIONS.has(action.name)) {
          sendEvent('confirm', {
            action: action.name,
            // b887f84b: an upload's selector/text may quote its source — never echoed.
            selector: action.name === 'upload' ? undefined : action.selector,
            text: action.name === 'upload' || action.text === undefined ? undefined : scrub(action.text),
            reasoning: emitReasoning,
          });
        }

        // Ticket c8c54edb — sidebar PRE-FLIGHT. A connected-but-hung sidebar web
        // view used to be discovered only after two wasted 25-35s dispatch
        // timeouts (bb89fe35): two model steps burned before the run said
        // anything. Before the FIRST action of a desktop run the web view must
        // prove it is alive with the Swift `ping` (its own 5s native deadline):
        //   - it answers, or answers 'Unsupported' (an app too old for the
        //     health actions) → proceed exactly as before;
        //   - no answer within the deadline → ONE restart (14e25b25); a fresh
        //     view that answers carries on, otherwise the run stops EARLY with
        //     the fault-naming message, or continues in the hosted cloud
        //     browser when that is up (the task gets done instead of dying).
        if (selection.kind === 'desktop' && !sidebarPreflightDone && typeof driver.ping === 'function') {
          sidebarPreflightDone = true;
          const preT0 = Date.now();
          const pingObs = await driver.ping().catch(() => undefined);
          if (!pingObs?.ok && !/Unsupported sidebar browser action/i.test(pingObs?.error || '') && Date.now() - preT0 >= sidebarPreflightHangMs) {
            const preMs = Date.now() - preT0;
            logger.warn(`browser agent: desktop sidebar did not answer the pre-flight ping (${preMs}ms) before the first action — web view hung (c8c54edb)`);
            let recovered: 'restarted' | 'hosted' | 'dead' = 'dead';
            if (!sidebarRecoveryState.restartUsed && typeof driver.restart === 'function') {
              sidebarRecoveryState.restartUsed = true;
              sendEvent('progress', {
                message: '⚠️ The Digby sidebar browser is connected but not responding — restarting its web view before the task starts…',
                stage: 'browser-capability',
              });
              const restartObs = await driver.restart().catch(() => undefined);
              if (restartObs?.ok) {
                recovered = 'restarted';
                logger.warn('browser agent: desktop sidebar web view hung at start — recreated via the restart action, run continues (c8c54edb)');
                sendEvent('progress', {
                  message: 'Sidebar web view restarted — starting the task on a fresh view.',
                  stage: 'browsing',
                });
              } else {
                logger.warn(`browser agent: desktop sidebar restart attempt failed at pre-flight: ${reduceErrorText(restartObs?.error) || 'no response'}`);
              }
            }
            if (recovered === 'dead' && input.sessionKey && BROWSER_SERVICE_ENABLED()) {
              const hostedUp = await sessionBrowserAvailable(input.sessionKey).catch(() => false);
              if (hostedUp) {
                await driver.close().catch(() => {});
                if (typeof (driver as any).setBanner === 'function') {
                  void (driver as any).setBanner('idle', { runId, reason: 'sidebar unresponsive' }).catch(() => {});
                }
                driver = bindHosted(new HostedBrowserDriver(input.sessionKey));
                selection = {
                  driver,
                  kind: 'hosted',
                  reason: 'The sidebar browser was connected but not responding — continuing in Digby’s hosted cloud browser.',
                  localStatus: selection.localStatus,
                };
                fallbackUsed = true;
                sidebarUnresponsiveStrikes = 0;
                recovered = 'hosted';
                await ensureRegistered().catch(() => {});
                sendEvent('progress', {
                  message: '⚠️ The Digby sidebar browser is connected but not responding to commands — continuing this task in Digby’s hosted cloud browser instead (fully quitting and reopening the Digby app, ⌘Q, re-creates the sidebar web view).',
                  stage: 'browser-route',
                });
                messages.length = 0;
                messages.push(
                  { role: 'system', content: buildSystemPrompt(selection.kind, false, input.attach === true, budget.attended, 'mac', maxSteps) },
                  { role: 'user', content: modelMessage },
                );
                break; // out of this turn's tool-call batch — re-plan on the hosted browser
              }
            }
            if (recovered === 'dead') {
              const detail = reduceErrorText(pingObs?.error) || 'Digby macOS sidebar browser did not respond.';
              sendEvent('progress', {
                message: `⚠️ The Digby macOS sidebar browser is connected but not responding — stopping before the task starts. ${detail}`,
                stage: 'browser-capability',
              });
              finalText =
                'TASK STOPPED EARLY — the Digby macOS sidebar browser is connected but not responding to commands. ' +
                `${detail} ` +
                'Tell the user to reset the sidebar browser — fully quitting and reopening the Digby app (⌘Q) re-creates its web view, no reinstall is needed — and then re-run the task, or re-run it on a different browser destination.';
              answeredByModel = false;
              stopReason = 'sidebar_unresponsive';
              terminal = true;
              break; // out of the tool-call batch; the step loop breaks on `terminal`
            }
          }
        }

        const actionT0 = Date.now();
        // Ticket eebeef31: every URL in the observation is reduced HERE, where it enters the
        // agent — the page URL, the tabs' and the links' — so no reader downstream prints a raw one.
        // (review round 10, main product line) the link reference is taken from the RAW href first, and the href
        // is reduced right after: the model navigates by the reference and never sees the URL
        // (review round 11) the hosted driver's answer was ALREADY referenced-then-reduced where
        // it entered the agent (session-browser-client.ts): withLinkRefs keeps a reference this
        // run can resolve, so it is never re-made from the reduced href; reduceObsUrls changes
        // nothing in an already reduced observation.
        const obs = reduceObsUrls(withLinkRefs(await driver.execute(action), linkScope));
        // Ticket c9493f91: the HARNESS timestamps every page load (UTC). A caller reads a
        // load's time from the result instead of asking the sub-agent for it — that
        // lookup (time.is, a time API) is what sent the agent into a reasoning stall.
        if (action.name === 'navigate') {
          // Scheme + host + path ONLY: never the userinfo, the query or the fragment —
          // a sign-in flow keeps passwords, session tokens and OAuth codes there, and
          // the scrub below only redacts values this run itself typed.
          const loadUrl = safePageLoadUrl(obs.url || action.url || lastUrl || '', true);
          if (loadUrl) {
            pageLoads.push({
              url: scrub(loadUrl),
              at: new Date().toISOString(),
              // "Loaded" needs a clean result: an observation carrying an error is a
              // failed load, whatever its ok flag says.
              ok: obs.ok !== false && !obs.error,
              // …and the error text is reduced the same way: a driver's failure message
              // repeats the target URL, credentials included.
              ...(obs.error ? { error: scrub(safeLoadError(obs.error)) } : {}),
            });
            if (pageLoads.length > BROWSER_PAGE_LOADS_MAX) pageLoads.shift();
          }
        }
        actionMs += Date.now() - actionT0;
        // Ticket 3676aa63 — a `download` observation carries the file's raw
        // bytes (base64). Mint the GeneratedFile HERE and strip the bytes from
        // the observation: the model only ever sees the saved file's name,
        // size and download link (never the base64, a transcript or a log).
        let downloadNote = '';
        if (action.name === 'download' && obs.ok && obs.downloadBase64) {
          const { saveBrowserDownload } = await import('./download-store');
          const saved = await saveBrowserDownload({
            userId,
            chatId: input.chatId,
            filename: obs.downloadFilename || 'download',
            mime: obs.downloadMime,
            base64: obs.downloadBase64,
          });
          delete obs.downloadBase64;
          if (saved.ok) {
            downloadNote =
              `\n\nSAVED FILE: "${saved.filename}" (${saved.bytes} bytes) — Digby file id ${saved.fileId}, saved to the user's Files page (/files).` +
              `\nDownload link (render as-is in done): ${saved.downloadPath}`;
            sendEvent('progress', { message: `Saved "${saved.filename}" (${saved.bytes} bytes) to your Files`, stage: 'browsing' });
          } else {
            downloadNote = `\n\nThe file bytes were fetched but could not be saved: ${saved.error}. Say so in done.`;
          }
        }
        if (obs.mode) localMode = obs.mode; // 4258335e — the local agent stamps the ACTUAL browser mode
        if (obs.url) lastUrl = obs.url;

        // Ticket bb89fe35: a CONNECTED-but-unresponsive desktop sidebar web
        // view (presence/heartbeat alive, WebContent process hung) returns
        // {ok:false} on the dispatch timeout for EVERY action, and nothing on
        // the Swift side ever fires. The loop used to grind on through the
        // whole step budget — prod runs of 12 and 16 steps, each stalling
        // 25-35s, ending in a near-empty wrap-up the user reads as a silent
        // failure. Two consecutive dispatch timeouts with no successful action
        // between them is a hung sidebar, not a slow page: end the run EARLY
        // with a clear, fault-naming error the user can act on.
        if (selection.kind === 'desktop' && !obs.ok && SIDEBAR_TIMEOUT_ERROR_RE.test(obs.error || '')) {
          // Mobile background graceful handoff: if the user backgrounded or locked
          // their phone mid-run, the mobile WebView drops presence immediately.
          // Hand off seamlessly to Digby's hosted cloud browser when available so
          // the task finishes in the background instead of dying on screen lock.
          const currentPlat = typeof driver.clientPlatform === 'function'
            ? driver.clientPlatform()
            : 'mac';
          if (
            !fallbackUsed
            && isClientBrowserPlatformMobile(currentPlat)
            && !(await driver.isAvailable().catch(() => false))
            && input.sessionKey
            && BROWSER_SERVICE_ENABLED()
            && (await sessionBrowserAvailable(input.sessionKey).catch(() => false))
          ) {
            fallbackUsed = true;
            await driver.close().catch(() => {});
            driver = bindHosted(new HostedBrowserDriver(input.sessionKey));
            selection = {
              driver,
              kind: 'hosted',
              reason: 'Mobile app moved to background — continuing seamlessly in Digby’s hosted cloud browser.',
              localStatus: selection.localStatus,
            };
            sidebarUnresponsiveStrikes = 0;
            sendEvent('progress', {
              message: 'Digby mobile moved to background — continuing seamlessly in Digby’s hosted cloud browser.',
              stage: 'browser-route',
            });
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content:
                `The user's mobile app moved to the background so the session switched to Digby's hosted cloud browser. ` +
                `${lastUrl ? `Navigate back to ${lastUrl} and continue.` : 'Re-issue the current navigation and continue.'}`,
            });
            break;
          }

          // Ticket 14e25b25: before counting this timeout as a hang strike,
          // make the sidebar prove which side died (see
          // sidebarTimeoutRecovery): 'alive' = the step merely lost its result
          // envelope — no strike, the model already holds the timeout error
          // and re-issues the step itself; 'restarted' = the web view was
          // re-created — reset the counter and continue on the fresh view;
          // 'dead' = count it toward the 2-strike abort.
          const recovery = await sidebarTimeoutRecovery(driver, sendEvent, sidebarRecoveryState);
          if (recovery === 'restarted') {
            sidebarUnresponsiveStrikes = 0;
          } else if (recovery === 'dead') {
            sidebarUnresponsiveStrikes++;
            if (sidebarUnresponsiveStrikes >= SIDEBAR_UNRESPONSIVE_STRIKE_LIMIT) {
              const detail = reduceErrorText(obs.error) || 'Digby macOS sidebar browser did not respond.';
              sendEvent('progress', {
                message: `⚠️ The Digby macOS sidebar browser is connected but not responding — ending this task early. ${detail}`,
                stage: 'browser-capability',
              });
              logger.warn(`browser agent: desktop sidebar unresponsive after ${sidebarUnresponsiveStrikes} consecutive dispatch timeouts — ending run early (bb89fe35)`);
              finalText =
                'TASK STOPPED EARLY — the Digby macOS sidebar browser is connected but not responding to commands. ' +
                `${detail} ` +
                'Tell the user to reset the sidebar browser — fully quitting and reopening the Digby app (⌘Q) re-creates its web view, no reinstall is needed — and then re-run the task, or re-run it on a different browser destination.';
              answeredByModel = false;
              stopReason = 'sidebar_unresponsive';
              terminal = true;
              break; // out of the tool-call batch; the step loop breaks on `terminal`
            }
          }
        } else if (obs.ok) {
          sidebarUnresponsiveStrikes = 0; // a completed action proves the sidebar is alive
        }

        // ticket 58cad87c — graceful CAPTCHA stop (the prod incident: a local-driver
        // session hit a CAPTCHA on swapcard, kept retrying, and degenerated into a
        // thousands-token mixed-language monologue). Deterministic sniff of the
        // observation; the model is told once (via its tool result below) to stop
        // and report — a second consecutive detection means it retried anyway, so
        // the loop force-stops into the wrap-up after this batch.
        const captchaHere = looksLikeCaptcha(`${obs.error || ''}\n${obs.content || ''}`);
        if (captchaHere) {
          captchaStrikes++;
          logger.warn(`browser agent: CAPTCHA / human-verification challenge detected at ${scrub(((u) => (u ? safeObsUrl(u) : 'current page'))(obs.url || action.url))} (strike ${captchaStrikes})`);
          sendEvent('progress', { message: '⚠️ This page is showing a CAPTCHA / human-verification challenge — I cannot solve those.', stage: 'browsing' });
        } else if (obs.ok) {
          captchaStrikes = 0;
        }

        // feedback b346ce80: the cloud driver discovers a BrightData zone-block
        // only when a CDP call is refused — and in the default prod config
        // (CLOUD_BROWSER_CDP unset) every cloud session is read-only from the
        // start. Either way the session would grind on, unable to click or
        // type, with the user's paired Mac sitting online. Re-route ONCE, the
        // moment an INTERACTIVE action is refused (pure-read sessions keep
        // scraping on cloud — they work fine there); the turn's remaining
        // cloud-planned calls are abandoned and the model re-plans against the
        // local driver next step.
        if (
          !fallbackUsed
          && selection.kind === 'cloud'
          && driver.wasInteractiveRefused?.() === true
        ) {
          const fbT0 = Date.now();
          const local = await selectLocalFallbackDriver(userId, { attach: input.attach === true, ...(input.sessionKey ? { sessionKey: input.sessionKey } : {}) }).catch(() => null);
          if (local) {
            fallbackUsed = true;
            local.driver = bindHosted(local.driver);
            logger.warn('browser agent: cloud cannot interact (zone-blocked or CDP disabled) — falling back to the local Mac browser');
            sendEvent('progress', { message: local.reason, stage: 'browser-route' });
            await driver.close().catch(() => {});
            connectMs += Date.now() - fbT0;
            selection = local;
            driver = local.driver;
            messages.length = 0;
            batchHistoryReset = true;
            messages.push(
              { role: 'system', content: buildSystemPrompt(selection.kind, false, input.attach === true, budget.attended, 'mac', maxSteps) },
              { role: 'user', content: modelMessage },
            );
            break; // out of this turn's tool-call batch — re-plan on local
          }
          connectMs += Date.now() - fbT0;
        }

        sendEvent('browser-observation', {
          action: action.name,
          ok: obs.ok,
          url: obs.url === undefined ? undefined : scrub(safeObsUrl(obs.url)),
          driver: selection.kind,
          // b887f84b (conductor re-review of 52904d56d8): an upload's result text
          // embeds the model-supplied fileName (`Uploaded: <name>`) and its error
          // embeds the selector — neither is echoed; static text outward.
          preview: action.name === 'upload'
            ? (obs.ok ? 'File attached.' : 'File could not be attached.')
            : obs.error ? `⚠️ ${scrub(reduceErrorText(obs.error))}` : scrub((obs.content || '').slice(0, 280)),
          reasoning: emitReasoning,
          ...(obs.tabs ? { tabs: obs.tabs } : {}),
          ...stamp(),
        });
        if (obs.screenshotBase64) {
          sendEvent('browser-observation', {
            action: 'screenshot', ok: true, url: obs.url === undefined ? undefined : scrub(safeObsUrl(obs.url)), driver: selection.kind,
            screenshotBase64: obs.screenshotBase64, ...(obs.screenshotMime ? { mime: obs.screenshotMime } : {}),
            ...(obs.tabs ? { tabs: obs.tabs } : {}),
            ...stamp(),
          });
        } else if (input.liveView !== false && typeof driver.liveView === 'function') {
          // Live view (2026-09-09): the panel shows the page after EVERY action,
          // independent of the model's sparing use of its screenshot tool.
          // Best-effort — the driver resolves null when there is nothing new.
          const lvT0 = Date.now();
          const lv = reduceObsUrls(await driver.liveView().catch(() => null));
          actionMs += Date.now() - lvT0;
          if (lv?.screenshotBase64) {
            sendEvent('browser-observation', {
              action: 'screenshot', ok: true, live: true,
              // b887f84b: an upload action's url is a source URL (possibly signed) — never a page url fallback.
              url: ((u) => (u === undefined ? undefined : scrub(u)))(lv.url || obs.url || (action.name === 'upload' ? undefined : (action.url ? safeObsUrl(action.url) : undefined))),
              driver: selection.kind, screenshotBase64: lv.screenshotBase64, mime: lv.mime,
              ...(lv.tabs ? { tabs: lv.tabs } : {}),
              ...stamp(),
            });
          }
        }

        // AGT-4 (after the frames, so the live view shows the blocked page while
        // a takeover is offered): a CAPTCHA / bot wall on a CLOUD browser (BrightData or the
        // hosted one) means the site blocks datacenter browsers. Once per
        // session: continue on the connected computer's browser through the
        // router's own fallback gate (same availability + capability checks as
        // the primary route, the explicit device honoured, never a destination
        // that is not available, never twice — fallbackUsed is shared with
        // b346ce80 above). With no computer online: say so plainly, and where
        // the driver's ceiling allows it (takeoverCapable), offer the takeover
        // and wait for the user. A local session is never moved.
        let blockedNote = '';
        let takeoverNote: string | null = null;
        if (captchaHere && !botWallHandled && (selection.kind === 'cloud' || selection.kind === 'hosted')) {
          botWallHandled = true;
          const fbT0 = Date.now();
          const fb = fallbackUsed
            ? null
            : await selectLocalFallbackDriver(userId, { attach: input.attach === true, ...(input.device ? { device: input.device } : {}) }).catch(() => null);
          if (fb) {
            fallbackUsed = true;
            const reason = 'This site blocks cloud browsers (it showed a CAPTCHA / bot check) — continuing on the browser of your connected computer.';
            logger.warn('browser agent: bot wall on a cloud browser — falling back to the connected computer\'s browser');
            sendEvent('progress', { message: reason, stage: 'browser-route' });
            await driver.close().catch(() => {});
            const wasTakeoverCapable = takeoverCapableNow();
            selection = { ...fb, reason };
            driver = fb.driver;
            captchaStrikes = 0;
            if (wasTakeoverCapable) {
              // The live view is now the computer's browser: no in-app takeover there.
              if (runRegistered) await ensureRegistered().catch(() => {});
              sendEvent('browser-observation', {
                action: 'takeover', ok: true, driver: selection.kind, runId, takeover: { capable: false, state: 'ended', reason: 'switched' },
              });
            }
            connectMs += Date.now() - fbT0;
            messages.length = 0;
            batchHistoryReset = true;
            messages.push(
              { role: 'system', content: buildSystemPrompt(selection.kind, false, input.attach === true, budget.attended, 'mac', maxSteps) },
              { role: 'user', content: modelMessage },
            );
            break; // out of this turn's tool-call batch — re-plan on the computer's browser
          }
          connectMs += Date.now() - fbT0;
          // An unattended run never waits for a takeover nobody will make.
          const canTakeOver = takeoverCapableNow() && !unattended;
          sendEvent('progress', {
            message: canTakeOver
              ? 'This site blocks cloud browsers (a CAPTCHA / bot check) and no computer of yours is connected to retry from. You can take over the browser in the live view and complete the check yourself — Digby is waiting.'
              : 'This site blocks cloud browsers (a CAPTCHA / bot check) and no computer of yours is connected to retry from. Open the Digby app on your Mac or PC, then ask again to continue from your own browser.',
            stage: 'browser-route',
          });
          blockedNote = '\nNo computer of the user\'s is connected, so the task cannot continue from their own browser. Say so plainly in done: they can open the Digby app on their Mac or PC and ask again'
            + (canTakeOver ? ', or take over the browser in the live view.' : '.');
          if (canTakeOver) {
            await ensureRegistered().catch(() => {});
            const t = await offerTakeoverAndWait(takeoverCtx(), 'captcha', TAKEOVER_OFFER_MS);
            if (t) await syncRunTabAfterTakeover();
            if (t) {
              extendDeadline(t.pausedMs);
              if (t.url) lastUrl = t.url;
              takeoverNote = t.note;
              captchaStrikes = 0;
            }
          }
        }

        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: takeoverNote
            // AGT-4: the user took over at the bot wall and handed back — the
            // fresh observation replaces the "stop and report" note.
            ? `${scrub(observationForModel(obs))}${downloadNote}\n\n${takeoverNote}`
            : scrub(observationForModel(obs)) + downloadNote + (captchaHere
              ? '\n\nNOTE: a CAPTCHA / human-verification challenge is blocking this page. Do NOT retry it and never attempt to bypass or solve it. Call done now with a short report: that the page is CAPTCHA-blocked, plus anything you gathered before the challenge.' + blockedNote
              : ''),
        });
      }

      // Ticket 167ae985: a clean terminal completion (done / ask_user / confirm /
      // sidebar_unresponsive) must NEVER have its stopReason overwritten to
      // 'degenerate' — check terminal BEFORE the strike hand-off below.
      if (terminal) break;

      // Ticket 167ae985: after strike 1, inject a concise recovery steer into the
      // feedback turn so open-weight/custom models stop narrating and emit only a
      // concise tool call or call done on the recovery step.
      if (degenerateTurns === 1 && !withheldDone && !batchHistoryReset) {
        const steer = '[HARNESS NOTE: Your previous turn contained repetitive prose. On this next turn, emit ONLY a concise tool call — or call done with your concrete findings — with no prose narration.]';
        const lastMsg = messages[messages.length - 1];
        if (lastMsg && lastMsg.role === 'tool' && typeof lastMsg.content === 'string') {
          lastMsg.content = `${lastMsg.content}\n\n${steer}`;
        } else {
          messages.push({ role: 'user', content: steer });
        }
      }

      // Two consecutive degenerate turns → the model is not recovering: hand off
      // to the observation-history wrap-up instead of burning the remaining steps
      // (58cad87c). Same for a retried CAPTCHA: the wrap-up composes the report
      // from what was gathered, with the CAPTCHA NOTE above in history.
      if (degenerateTurns >= 2 || captchaStrikes >= 2) {
        stopReason = captchaStrikes >= 2 ? 'captcha' : 'degenerate';
        if (degenerateTurns >= 2) {
          sendEvent('progress', { message: 'The browser model started repeating itself — wrapping up with what was gathered.', stage: 'browsing' });
        }
        break;
      }

      if (reasoningLeakTurns >= 2) {
        stopReason = 'reasoning_leak';
        reasoningWithheld = true;
        sendEvent('progress', { message: 'The browser model emitted repeated working notes — wrapping up with what was gathered.', stage: 'browsing' });
        break;
      }

      if (withheldDone && !batchHistoryReset) break;
    }

    // Ran out of steps without an explicit answer, OR the answer degenerated into
    // a repetitive monologue (prod session 7be7440a returned a 'Let me…' loop that
    // answered none of the requested checks) → force a clean task-focused wrap-up.
    // Ticket c9493f91: the same gate now withholds reasoning-style output. The
    // incident's payload was NOT repetitive — filler ticks ("(Go.) (Act.) …")
    // interleaved with varied working notes — so isDegenerate passed it and tens of
    // thousands of characters of the agent's own reasoning came back as the report.
    const withheldLeak = finalText ? looksLikeReasoningLeak(finalText, 'turn') : null;
    if (!finalText || isDegenerate(finalText) || withheldLeak?.leak) {
      // The budget question is answered from the stop reason the LOOP produced — the
      // leak / degenerate labels below replace it, and the stall report needs it.
      const budgetExhausted = stopReason === 'max_steps' || stopReason === 'deadline';
      if (isDegenerate(finalText)) {
        stopReason = 'degenerate';
      } else if (withheldLeak?.leak) {
        // Never surfaced: the agent's working notes are not a report. The wrap-up
        // re-asks over the observation history instead.
        stopReason = 'reasoning_leak';
        reasoningWithheld = true;
        logger.warn(`browser agent: withheld reasoning-style output (${finalText.length} chars, stage 1) — c9493f91 guard`, { ...withheldLeak });
      } else if (!emptyContentBreak && stopReason === 'max_steps') {
        stopReason = confirmStopHits > 0 ? 'confirm_handoff' : deadlineHit ? 'deadline' : 'max_steps';
      }
      answeredByModel = false; // the harness wrap-up, not the model's own done
      const wrapT0 = Date.now();
      let wrapTimedOut = false;
      let wrapped = '';
      try {
        const wrap = await glmChat({
          messages: [
            ...messages,
            { role: 'user', content: `Answer the ORIGINAL task now: "${String(message || '').slice(0, 500)}". Give the concrete findings / pass-or-fail for each requested item based on what you saw. Do NOT narrate your next steps or repeat yourself.` },
          ],
          // Wave B101 + Wave B111: keep wrap-up at 'low' reasoningEffort after
          // mid-run timeouts, degenerate loops, or reasoning leaks so the model
          // emits a concise report instead of re-entering a thinking spiral.
          reasoningEffort: (modelTimeoutBreak || stopReason === 'degenerate' || stopReason === 'reasoning_leak') ? 'low' : 'high',
          // 8192, not 4096: with reasoning_effort:"high" the model can spend a
          // small budget entirely on reasoning and return EMPTY content — the
          // fcc28eba empty-content hazard recurring inside the wrap-up itself.
          maxTokens: 8192,
          temperature: 0.2,
          timeout: modelTimeoutBreak ? 45000 : 60000,
        });
        modelMs += Date.now() - wrapT0;
        wrapped = stripThink(wrap.content) || '';
      } catch (wrapErr) {
        modelMs += Date.now() - wrapT0;
        if (!isBrowserModelTimeoutError(wrapErr)) throw wrapErr;
        wrapTimedOut = true;
        logger.info('browser agent: wrap-up model turn timed out — falling back to deterministic observation summary');
      }
      // 'final' tier: the point of no return — only a tick run, a recurring plan or
      // first-person tool-call talk in the agent's OWN (unquoted) voice withholds the
      // wrap-up's text (c9493f91). When nothing was withheld for reasoning, a REPETITIVE
      // wrap-up keeps its long-standing dead-end / budget wording below (7fc4b4bb test
      // 3). When reasoning was already withheld and the wrap-up fails too — repetitive
      // or not — the caller gets the stall report: both outputs were unusable.
      const wrappedDegenerate = !!wrapped && isDegenerate(wrapped);
      const wrappedVerdict = wrapped && !wrappedDegenerate ? looksLikeReasoningLeak(wrapped, 'final') : null;
      const wrappedLeak = wrappedVerdict?.leak === true;
      // cbcaeca0: the wrap-up's OWN answer gets the same check — a sub-agent that narrated
      // instead of reporting once can do it again when re-asked. A second plan-only turn is
      // not a report either: fall to the explicit wording below. Either check withholds the
      // wrap-up on its own.
      const wrapUnfinished = wrapped && !wrappedDegenerate ? looksLikeUnfinishedTurn(wrapped).unfinished : false;
      finalText = (wrapped && !wrappedDegenerate && !wrappedLeak && !wrapUnfinished)
        ? (withheldTurnThenAnswered = withheldTurn, wrapped)
        // The wrap-up itself came back as the agent's working notes → a structured
        // stall report built ONLY from harness facts (steps, recorded page loads).
        : (reasoningWithheld || wrappedLeak)
          ? (() => {
            stopReason = 'reasoning_leak';
            if (wrappedVerdict) logger.warn(`browser agent: withheld reasoning-style output (${wrapped.length} chars, stage 2) — c9493f91 guard`, { ...wrappedVerdict });
            return buildBrowserStallReport({ steps, maxSteps, budgetExhausted, pageLoads });
          })()
        : ((modelTimeoutBreak || wrapTimedOut) && (steps > 0 || pageLoads.length > 0))
          ? buildBrowserTimeoutFallbackReport({ steps, maxSteps, pageLoads })
        // Triggered by an empty-content turn OR a degenerated answer — the
        // message must be honest for both (review N1).
        // Ticket 7fc4b4bb: step-budget / deadline exhaustion is NOT a dead-end
        // source. The dead-end wording below was written for read/lookup tasks;
        // applied to an interactive errand (the prod NVIDIA form fill routed
        // correctly to the desktop sidebar browser, hit the step cap, and the
        // calling model then abandoned the user's request for good). When the
        // run ended for BUDGET reasons, tell the caller it may CONTINUE the
        // errand instead of treating the page as broken.
        : (stopReason === 'max_steps' || stopReason === 'deadline')
          ? 'The browser agent ran out of ' + (stopReason === 'deadline' ? 'its time budget' : 'its step budget') + ' before producing a report — this is not evidence the page is broken. If this was an interactive errand (form fill, sign-in, checkout), call browser_task AGAIN once with a short continuation task; the desktop sidebar browser keeps its open tabs, so there you can continue in the tab already at that URL — on any other destination, re-include the URL and any sign-in state in the continuation task. If it exhausts the budget again or the second call is refused, stop and report exactly what is left to do. If it was a read/lookup, do not retry the same page this run: answer from the information you already have (say plainly that the page could not be read) or fall back to search_engine snippets.'
          : 'The browser agent could not complete the task in the allotted steps — it returned no usable report. Do NOT retry this same lookup with browser_task or a variant of it in this run: a browser attempt that ends with no report is a dead end for this source, not a hiccup. Answer from the information you already have (say plainly that the page could not be read), or fall back to search_engine snippets.';
    }
  } finally {
    // A hosted run closes the tab it claimed, and only then does the run record
    // that names that tab disappear (review P-5). The caller waits a bounded
    // 5s; when teardown outlasts that, the record goes when teardown finishes.
    let tornDown = false;
    const teardown = driver.close().catch(() => {}).finally(() => { tornDown = true; });
    await Promise.race([teardown, new Promise<void>((r) => setTimeout(r, 5_000))]);
    // AGT-4: the run record, any takeover and any unread inbox end with the run.
    if (runRegistered) {
      void notifyLiveActivity('end', 'Done', { step: steps, url: lastUrl });
      // The record that names the run's tab is removed only once that tab is
      // CONFIRMED closed: a close the service never acknowledged must not
      // orphan the tab (review K6). Callers wait a bounded 5s at most.
      const confirmed = async (): Promise<boolean> => {
        const d = driver as any;
        return typeof d.teardownConfirmed !== 'function' || d.teardownConfirmed();
      };
      if (await confirmed()) {
        await endBrowserRun(runId).catch(() => {});
      } else if (!tornDown) {
        void teardown.then(confirmed).then((ok) => (ok ? endBrowserRun(runId).catch(() => {}) : undefined)).catch(() => {});
      } else {
        logger.warn(`browser agent: run ${runId} ended with its tab not confirmed closed — run record kept so the tab can still be identified`);
      }
    }
  }

  // AGT-4: a page can echo a typed value back into the model's answer.
  finalText = scrub(finalText);
  // Ticket c9493f91: whatever is returned is length-bounded — an undetected leak can
  // no longer be injected "whole" into the caller's context.
  finalText = clampBrowserReport(finalText);
  knownValues.clear();
  streamFinal(finalText, sendEvent);

  // feedback c3c06260: when the session ENDS on a cloud driver that cannot
  // interact (and no local fallback engaged — kind would be 'local' then), the
  // calling agent must get a hard, cause-naming capability signal at the
  // tool-result surface — not discover it from sub-agent narration several
  // steps in. Read-only findings still ride along; nothing is discarded.
  //
  // Ticket ccd634fb (nightly query suite 2026-10-06, 05-tools-browser): with CLOUD_BROWSER_CDP off
  // EVERY cloud session is read-only, so the banner fired on every pure page read too — "open
  // example.com and tell me the heading" came back headed "INTERACTION UNAVAILABLE (hard capability
  // limit)" over a correct answer, the calling model padded the reply with a read-only disclaimer
  // and the suite read the tool as FAILED. The banner now fires only when the limit BIT: an
  // interactive action was refused, the model flagged needs_interaction on done, its answer says it
  // could not click / log in / interact, or the session did not end on the model's own answer
  // (wrap-up / ask_user). Otherwise the result header carries a one-line readOnlyNote.
  let capabilityNotice: string | undefined;
  let readOnlyNote: string | undefined;
  // cbcaeca0: a withheld plan-only turn that the wrap-up then answered IS the model's
  // answer — the caller asked for a report and got one. Counting it as "not answered by
  // the model" made the cloud capability check below fire the hard INTERACTION-UNAVAILABLE
  // banner over a correct report (review H3). Scoped to the withheld-turn route ONLY (the
  // pre-existing empty-content wrap-up keeps the banner ticket ccd634fb pinned), and set
  // only when the wrap-up returned a USABLE report — a second narration leaves it false, so
  // the caller gets finished:false and the honest dead-end wording.
  if (finalText && !answeredByModel && withheldTurnThenAnswered) answeredByModel = true;
  // Ticket 3676aa63 (from e1c18a62): a run that ended because it RAN OUT OF
  // STEPS (or its time budget) without the model's own answer must say so to
  // the USER, not only to the calling model through the tool-result banner.
  // The sub-session's progress events are private — tool-executor.ts forwards
  // this one stage ('browser-budget') as the calling run's plain-language
  // status line (chat-agent/status-voice.ts passes plain unknown stages
  // through). A model answer ON its last allowed step is a finished run
  // (answeredByModel true) and emits nothing here.
  if (!answeredByModel && (stopReason === 'max_steps' || stopReason === 'deadline')) {
    sendEvent('progress', {
      stage: 'browser-budget',
      message: stopReason === 'deadline'
        ? 'Ran out of time for this browser run — stopping with what was gathered.'
        : `Ran out of browser steps${typeof maxSteps === 'number' ? ` (${maxSteps} of ${maxSteps})` : ''} — stopping with what was gathered.`,
    });
  }
  if (selection.kind === 'cloud') {
    const cap = driver.interactionCapability?.();
    const limitBit = driver.wasInteractiveRefused?.() === true
      || doneNeedsInteraction
      || !answeredByModel
      || answerReportsInteractionLimit(finalText);
    if (cap && cap !== 'cdp' && !limitBit) {
      readOnlyNote = 'read-only cloud browser (no click/type/scroll was attempted this session)';
    } else if (cap && cap !== 'cdp') {
      const causeSentence =
        cap === 'zone-blocked'
          ? "the " + PROXY_DISPLAY_NAME + " zone rejected this server's egress IP (407 ip_forbidden) — it is not on the zone's IP allowlist"
          : cap === 'disabled-by-config'
            ? 'interactive cloud browsing is disabled on this server (CLOUD_BROWSER_CDP is off because the MCP gateway cannot hold a live browser session between calls)'
            : 'the live interactive browser session failed to start (transient gateway/upstream error)';
      capabilityNotice =
        'INTERACTION UNAVAILABLE — this browser session ran READ-ONLY. The cloud browser could not ' +
        `click, type, scroll, or screenshot: ${causeSentence}. ` +
        `Local Mac browser fallback: ${selection.localStatus || 'not checked'}. ` +
        'Read-only findings in the answer are valid, but any part of the task needing interaction ' +
        '(clicks, typing, scrolling, login) was NOT completed. To restore interaction: allowlist ' +
        "this server's egress IP in the " + PROXY_DISPLAY_NAME + " zone (the " +
        "get_platform_network_info tool reports the live IP), or pair/update the user's Mac app " +
        'to v0.2.0+.';
      sendEvent('progress', { message: capabilityNotice, stage: 'browser-capability' });
      logger.warn(`browser agent: ${capabilityNotice}`);
    }
  }

  return {
    finalResponse: finalText,
    elapsed: Date.now() - started,
    title: null,
    driverUsed: selection.kind,
    driverReason: selection.reason,
    ...(pageLoads.length ? { pageLoads } : {}),
    // 4258335e: attachNote names WHY a requested CDP-attach will not run (agent
    // too old) — the caller can answer "why didn't my own Chrome engage?".
    // e6b16c4e: for a LOCAL run, re-read the device's presence NOW — a device
    // that died mid-task (the Windows-agent incident) must read 'offline …' in
    // the header, not the selection-time 'connected (Windows agent v0.9.0)'.
    localBrowserStatus: await (async () => {
      const note = driver.attachNote?.();
      const targetId = typeof driver.targetClientId === 'function'
        ? driver.targetClientId()
        : undefined;
      const plat = typeof driver.clientPlatform === 'function'
        ? driver.clientPlatform()
        : 'mac';
      const base = selection.kind === 'local' && selection.localAgentId
        ? await freshLocalBrowserStatus(selection.localAgentId, selection.localStatus || 'local browser')
        : selection.kind === 'desktop'
          // e6b16c4e parity for the desktop sidebar (bb89fe35): a sidebar that
          // died mid-task must read 'offline …' in the header, not the
          // selection-time 'connected (Digby macOS native sidebar browser)'.
          ? await freshDesktopSidebarStatus(userId, selection.localStatus || 'Digby macOS native sidebar browser', {
            ...(targetId ? { targetClientId: targetId } : {}),
            platform: plat,
          })
          : selection.localStatus;
      return note ? `${base} · ${note}` : base;
    })(),
    capabilityNotice,
    // cbcaeca0: true only when the text below is the sub-agent's own usable answer (its
    // done / model answer, or a wrap-up that answered after a withheld turn). A budget or
    // deadline stop reason does NOT by itself mean the task is unfinished.
    finished: answeredByModel && !!finalText,
    ...(readOnlyNote ? { readOnlyNote } : {}),
    attachRequested: input.attach === true,
    localBrowserMode: localMode,
    steps,
    /** Ticket b887f84b — the cap this run was given, so the caller can say
     *  "step N of M" instead of a bare INCOMPLETE. */
    maxSteps,
    stageTiming: {
      connectMs,
      modelMs,
      actionMs,
      totalSteps: steps,
      maxSteps,
      stopReason,
    },
  };
}
