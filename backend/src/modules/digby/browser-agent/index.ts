/**
 * Browser Agent — open-source (GLM-5.3, reasoning_effort:"high") web automation.
 *
 * Public surface used by the crossmodel controller's `browser_agent` patience mode.
 */

export { runBrowserAgentSession, BROWSER_TOOL_SCHEMA } from './glm-loop';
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
export type {
  BrowserTaskBudgetInput,
  BrowserTaskBudget,
  FinalConfirmCategory,
  FinalConfirmMatch,
} from './browser-budget';
export { selectBrowserDriver } from './router';
export * from './types';
