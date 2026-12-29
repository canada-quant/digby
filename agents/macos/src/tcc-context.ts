/**
 * TCC attribution context for a CLI invocation (ticket a52f7c08, 2026-12-02).
 *
 * THE MISHAP (observed live on mac-host, agent 0.9.31): `digby-agent
 * fda-check` run from a Terminal shell printed "FDA_MISSING: Full Disk Access
 * is not granted to this helper yet" while the launchd-started DigbyAgent
 * daemon was reading chat.db fine minutes later (the platform's imessage
 * tools returned live chats through the bridge). macOS evaluates a TCC
 * file-read against the chain's "responsible process" — the app that launched
 * the process (Terminal.app here, which holds no Full Disk Access), not the
 * executable's own entry — so the CLI's chat.db probe denied and the
 * diagnostic blamed the HELPER's grant for the LAUNCHING TERMINAL's context,
 * producing a wrong instruction to change a security setting that was
 * already correct.
 *
 * This module is pure env inspection (no fs, no ps, no network) so it is
 * unit-testable on any platform. It answers ONE question: was this process
 * launched by an interactive terminal app or SSH session (attribution
 * inherited from that app), or does it look like a launchd/installer context
 * (attribution genuinely this executable's own)?
 */

export interface CliTccContext {
  /**
   * True when this process was launched from an interactive terminal app or
   * an SSH session: macOS's "responsible process" for its file reads is then
   * that app, NOT this executable, so a chat.db denial here reflects the
   * launching app's grant — it says nothing about the DigbyAgent daemon's
   * own Full Disk Access.
   */
  inherited: boolean;
  /** Human label for the likely responsible process (set only when inherited). */
  label: string | null;
}

/** Known TERM_PROGRAM values → the app macOS will charge file reads to. */
const TERM_PROGRAM_LABELS: Record<string, string> = {
  apple_terminal: 'Terminal.app',
  'iterm.app': 'iTerm2',
  vscode: 'the VS Code integrated terminal',
  code: 'the VS Code integrated terminal',
  ghostty: 'Ghostty',
  wezterm: 'WezTerm',
  hyper: 'Hyper',
  kitty: 'kitty',
  alacritty: 'Alacritty',
  tmux: 'tmux (which inherits its launching terminal)',
  screen: 'screen (which inherits its launching terminal)',
};

/**
 * Best-effort detection of the launching context.
 *
 * TERM_PROGRAM covers every mainstream macOS terminal (Terminal.app sets
 * `Apple_Terminal`; iTerm2, VS Code, Ghostty, WezTerm, kitty, Alacritty,
 * tmux and screen each set their own name — an unknown value still reads as
 * a terminal, labeled with the raw value). The SSH_* variables cover sshd
 * sessions (the TCC pane's `sshd-keygen-wrapper` entry is exactly this
 * context — an SSH-launched probe is charged to sshd, not to this binary).
 * A launchd-started process (the DigbyAgent daemon) sets NONE of these,
 * which is precisely the case where a chat.db denial genuinely is the
 * helper's own.
 *
 * sudo nuance: `sudo` may strip TERM_PROGRAM, in which case a terminal run
 * under sudo reads as non-inherited. That only makes the diagnostic MORE
 * conservative (it keeps the FDA_MISSING wording), never less honest, so it
 * is acceptable for a heuristic whose only job is to AVOID a false negative.
 */
export function cliTccAttribution(env: NodeJS.ProcessEnv = process.env): CliTccContext {
  const termProgram = typeof env.TERM_PROGRAM === 'string' ? env.TERM_PROGRAM.trim() : '';
  if (termProgram) {
    const label =
      TERM_PROGRAM_LABELS[termProgram.toLowerCase()] ??
      `the terminal named by TERM_PROGRAM=${termProgram}`;
    return { inherited: true, label };
  }
  if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) {
    return { inherited: true, label: 'the SSH session (sshd)' };
  }
  return { inherited: false, label: null };
}
