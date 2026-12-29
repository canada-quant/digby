/**
 * The CLI surface manifest (tickets c3c85c5b + 2f775bfa, merged) — ONE list
 * of the agent's subcommands, consumed by the usage banner (index.ts
 * main()) and the docs-drift test, so the banner, the docs and the actual
 * `case` arms can never drift apart again. Before 0.9.32 the banner named
 * 6 of 9 commands (`unattended`, `remote-access` and then-
 * `calendar_consent_status` were implemented but undocumented), and the
 * doc-comment at the top of index.ts listed 3.
 *
 * 2f775bfa's verified-surface rule (kept): commands with arguments carry
 * their sub-parser's EXACT usage syntax on the banner's command line —
 * test/cli-surface.2f775bfa.test.mjs cross-checks each of those against the
 * sub-parser's own `Usage:` line, so guidance can trust the banner.
 */

/** One CLI subcommand. `summary` is one short line — it renders in the
 *  banner. `usage` (when the command takes arguments) is the sub-parser's
 *  exact verb/flag syntax, rendered on the command line. */
export interface CliCommand {
  name: string;
  usage?: string;
  summary: string;
}

export const CLI_COMMANDS: CliCommand[] = [
  { name: 'pair', summary: 'Interactive pairing with the code from the Digby web UI' },
  { name: 'run', summary: 'Run the agent daemon loop' },
  { name: 'status', summary: 'Print pairing state + chat.db access, daemon verdict' },
  { name: 'doctor', usage: '[--json] [--open <pane>]', summary: 'Authoritative permission self-report from the daemon' },
  { name: 'selftest', summary: 'Offline smoke test of this build' },
  { name: 'fda-check', summary: 'Full Disk Access probe — asks the daemon first (exit 0/3/4)' },
  { name: 'calendar_consent_status', summary: 'Last calendar consent episode — asks the daemon first' },
  { name: 'unattended', usage: '<status|enable <loginUser>|disable>', summary: '"Unattended / autonomous use" preset (enable <loginUser> REQUIRED — never defaulted from $USER; prompts for the account password)' },
  { name: 'remote-access', usage: '<status|enable <account> [tunnelInterface]|disable>', summary: 'Brokered Screen Sharing posture (enable requires sudo; the interface defaults to utun)' },
  { name: 'update-watchdog', usage: '<agentRoot> <backupDir> <deadlineMs>', summary: 'Internal: self-update rollback watchdog (spawned by trySelfUpdate)' },
];

/** The usage banner: `Usage: digby-agent <a|b|…>` plus an aligned Commands:
 *  block. Commands with a usage line render `  <name> <usage>` with their
 *  summary on a 10-space continuation line (2f775bfa's format, which its
 *  drift-guard parser reads); plain commands render `  <name>  <summary>`
 *  on one line. */
export function usageBanner(): string {
  const names = CLI_COMMANDS.map((c) => c.name);
  const width = Math.max(...names.map((n) => n.length));
  const lines: string[] = [
    `Usage: digby-agent <${names.join('|')}>`,
    '',
    'Commands:',
  ];
  for (const c of CLI_COMMANDS) {
    if (c.usage) {
      lines.push(`  ${c.name} ${c.usage}`);
      lines.push(`          ${c.summary}`);
    } else {
      lines.push(`  ${c.name.padEnd(width)}  ${c.summary}`);
    }
  }
  return lines.join('\n');
}
