#!/usr/bin/env node
/**
 * digby — Digby Code from your terminal. Entry point: parse, dispatch, exit code.
 * Exit codes: 0 ok · 1 the run / request failed · 2 usage · 3 auth / config · 130 interrupted.
 */

import { parseCommandLine, UsageError, HELP } from './args';
import { ApiError } from './api';
import { VERSION } from './version';
import { AuthError, EXIT, type Io } from './commands/common';
import { loginCommand, logoutCommand } from './commands/login';
import { statusCommand } from './commands/status';
import { doctorCommand } from './commands/doctor';
import { sessionsCommand } from './commands/sessions';
import { skillsCommand } from './commands/skills';
import { codeCommand } from './commands/code';
import { importCommand } from './commands/import';
import { acpCommand } from './commands/acp';

export async function main(argv: string[], io: Io): Promise<number> {
  const write = (s: string) => io.stderr.write(`${s}\n`);
  try {
    const cmd = parseCommandLine(argv);
    switch (cmd.kind) {
      case 'help':
        io.stdout.write(`${HELP[cmd.topic ?? 'main'] ?? HELP.main}\n`);
        return EXIT.ok;
      case 'version':
        io.stdout.write(`${VERSION}\n`);
        return EXIT.ok;
      case 'login': return await loginCommand(cmd, io);
      case 'logout': return await logoutCommand(cmd, io);
      case 'status': return await statusCommand(cmd, io);
      case 'doctor': return await doctorCommand(cmd, io);
      case 'sessions': return await sessionsCommand(cmd, io);
      case 'skills': return await skillsCommand(cmd, io);
      case 'code': return await codeCommand(cmd, io);
      case 'import': return await importCommand(cmd, io);
      case 'acp': return await acpCommand(cmd, io);
    }
  } catch (err: any) {
    if (err instanceof UsageError) { write(`digby: ${err.message}`); return EXIT.usage; }
    if (err instanceof AuthError) { write(`digby: ${err.message}`); return EXIT.auth; }
    if (err instanceof ApiError) {
      write(`digby: ${err.message}`);
      return err.status === 401 || err.status === 403 ? EXIT.auth : EXIT.failed;
    }
    write(`digby: ${err?.stack ?? err}`);
    return EXIT.failed;
  }
  return EXIT.ok;
}

if (require.main === module) {
  main(process.argv.slice(2), { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, env: process.env, cwd: process.cwd() })
    .then((code) => { process.exitCode = code; })
    .catch((err) => { process.stderr.write(`digby: ${err?.stack ?? err}\n`); process.exitCode = EXIT.failed; });
}
