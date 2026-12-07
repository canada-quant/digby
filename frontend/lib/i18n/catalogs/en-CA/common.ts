/** en-CA (source) — shared buttons, dialogs, toasts and empty / error states. */
const common = {
  close: 'Close',
  cancel: 'Cancel',
  delete: 'Delete',
  create: 'Create',
  move: 'Move',
  retry: 'Retry',
  retrying: 'Retrying…',
  loadError: "Couldn't load this — check your connection and try again.",
  backToPreviousPage: 'Back to previous page',
  showPassword: 'Show password',
  hidePassword: 'Hide password',
  loading: 'Loading…',
  failed: 'Failed.',
  serverUnreachable: 'Could not reach the server — try again.',
} as const;

export default common;
