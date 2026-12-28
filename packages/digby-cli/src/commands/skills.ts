/**
 * `digby skills <list|install|import|review>` — manage SKILL.md libraries from
 * the terminal, install scanned remote skills (agentskills.io / GitHub), import
 * local SKILL.md files or directories, and review Digby-proposed skills.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Command } from '../args';
import { ApiError } from '../api';
import { connect, EXIT, type Io } from './common';

type SkillsCmd = Extract<Command, { kind: 'skills' }>;

const MAX_SKILL_BYTES = 64 * 1024;

function isRemoteUrl(target: string): boolean {
  const s = target.trim();
  return /^https?:\/\//i.test(s) || /^(?:www\.)?agentskills\.io\//i.test(s);
}

function collectLocalSkillFiles(targetPath: string, cwd: string): string[] {
  const resolved = path.resolve(cwd, targetPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`path not found: ${targetPath}`);
  }
  const st = fs.statSync(resolved);
  if (st.isFile()) return [resolved];
  if (!st.isDirectory()) throw new Error(`not a file or directory: ${targetPath}`);

  const direct = path.join(resolved, 'SKILL.md');
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
    return [direct];
  }
  const files: string[] = [];
  for (const entry of fs.readdirSync(resolved, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const nested = path.join(resolved, entry.name, 'SKILL.md');
    if (fs.existsSync(nested) && fs.statSync(nested).isFile()) {
      files.push(nested);
    }
  }
  return files.sort();
}

export async function skillsCommand(cmd: SkillsCmd, io: Io): Promise<number> {
  const { api } = await connect(io, { profile: cmd.profile });

  if (cmd.action === 'list') {
    const data = await api.listSkills();
    if (cmd.json) {
      io.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
      return EXIT.ok;
    }
    io.stdout.write(`Personal skills (${data.skills.length}/${data.limit}):\n`);
    if (!data.skills.length) {
      io.stdout.write('  (none yet — run "digby skills install <url-or-path>" to add one)\n');
    } else {
      for (const s of data.skills) {
        const badge = s.scan?.verdict === 'warn' ? ' [warn]' : '';
        io.stdout.write(`  - ${s.name}${badge}: ${s.description}\n`);
      }
    }
    if (data.library?.length) {
      io.stdout.write(`\nBuilt-in library (${data.library.length}):\n`);
      for (const s of data.library.slice(0, 20)) {
        io.stdout.write(`  - ${s.name}: ${s.description}\n`);
      }
      if (data.library.length > 20) {
        io.stdout.write(`  ... and ${data.library.length - 20} more\n`);
      }
    }
    if (data.pendingSuggestions > 0) {
      io.stdout.write(`\nPending proposals: ${data.pendingSuggestions} (run "digby skills review")\n`);
    }
    return EXIT.ok;
  }

  if (cmd.action === 'install' && cmd.target && isRemoteUrl(cmd.target)) {
    const saved = await api.importSkillUrl(cmd.target, cmd.name);
    if (cmd.json) {
      io.stdout.write(`${JSON.stringify(saved, null, 2)}\n`);
      return EXIT.ok;
    }
    io.stdout.write(`Installed skill "${saved.name}" from ${saved.resolvedUrl ?? cmd.target}\n`);
    if (saved.scan?.verdict === 'warn') {
      io.stderr.write(`note: scanner reported warnings (${saved.scan.counts?.warn ?? 1}) — review in Account -> Skills.\n`);
    }
    if (saved.ignoredKeys?.length) {
      io.stderr.write(`note: ignored front-matter keys: ${saved.ignoredKeys.join(', ')}\n`);
    }
    return EXIT.ok;
  }

  if (cmd.action === 'install' || cmd.action === 'import') {
    const target = cmd.target ?? '';
    let files: string[];
    try {
      files = collectLocalSkillFiles(target, io.cwd);
    } catch (err: any) {
      io.stderr.write(`digby skills: ${err?.message ?? err}\n`);
      return EXIT.failed;
    }
    if (!files.length) {
      io.stderr.write(`digby skills: no SKILL.md found at ${target}\n`);
      return EXIT.failed;
    }
    const results: Array<{ file: string; ok: boolean; name?: string; error?: string }> = [];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      if (Buffer.byteLength(content, 'utf8') > MAX_SKILL_BYTES) {
        results.push({ file, ok: false, error: 'exceeds 64 KB limit' });
        continue;
      }
      try {
        const saved = await api.importSkill(content, files.length === 1 ? cmd.name : undefined);
        results.push({ file, ok: true, name: saved.name });
      } catch (err: any) {
        const msg = err instanceof ApiError ? err.message : String(err?.message ?? err);
        results.push({ file, ok: false, error: msg });
      }
    }
    if (cmd.json) {
      io.stdout.write(`${JSON.stringify({ imported: results }, null, 2)}\n`);
    } else {
      for (const r of results) {
        if (r.ok) io.stdout.write(`Imported "${r.name}" (${path.relative(io.cwd, r.file) || r.file})\n`);
        else io.stderr.write(`Skipped ${path.relative(io.cwd, r.file) || r.file}: ${r.error}\n`);
      }
    }
    return results.some((r) => r.ok) ? EXIT.ok : EXIT.failed;
  }

  // action === 'review'
  const suggestions = await api.listSkillSuggestions();
  const resolveSuggestionId = (query: string): string | null => {
    const q = query.trim();
    const exact = suggestions.pending.find((s) => s.id === q || s.name === q);
    if (exact) return exact.id;
    const prefix = suggestions.pending.filter((s) => s.id.startsWith(q));
    if (prefix.length === 1) return prefix[0].id;
    if (prefix.length > 1) {
      io.stderr.write(`digby skills review: ambiguous id prefix "${q}" (matches ${prefix.map((s) => s.id.slice(0, 8)).join(', ')})\n`);
      return null;
    }
    io.stderr.write(`digby skills review: no pending suggestion matching "${q}"\n`);
    return null;
  };

  if (cmd.accept) {
    const id = resolveSuggestionId(cmd.accept);
    if (!id) return EXIT.failed;
    const res = await api.acceptSkillSuggestion(id);
    if (cmd.json) io.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    else io.stdout.write(`Accepted proposal "${res.skill.name}" (id ${res.skill.id.slice(0, 8)})\n`);
    return EXIT.ok;
  }

  if (cmd.reject) {
    const id = resolveSuggestionId(cmd.reject);
    if (!id) return EXIT.failed;
    const res = await api.rejectSkillSuggestion(id);
    if (cmd.json) io.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    else io.stdout.write(`Rejected proposal "${res.suggestion.name}"\n`);
    return EXIT.ok;
  }

  if (cmd.json) {
    io.stdout.write(`${JSON.stringify(suggestions, null, 2)}\n`);
    return EXIT.ok;
  }
  if (!suggestions.pending.length) {
    io.stdout.write('No pending skill proposals.\n');
    return EXIT.ok;
  }
  io.stdout.write(`Pending skill proposals (${suggestions.pending.length}):\n`);
  for (const s of suggestions.pending) {
    io.stdout.write(`  ${s.id.slice(0, 8)}  ${s.name} — ${s.description}\n`);
    if (s.rationale) io.stdout.write(`            why: ${s.rationale}\n`);
  }
  io.stdout.write('\nRun "digby skills review --accept <id>" or "--reject <id>" to decide.\n');
  return EXIT.ok;
}
