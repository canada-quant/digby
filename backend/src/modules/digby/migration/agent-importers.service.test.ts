/**
 * Agent Config Importers (`.claude` / `.cursor` / `.codex` / `.openclaw`) tests:
 *  - Dry-run preview & pure bundle parsing across all 4 agent ecosystems
 *  - Mandatory secret scrubbing & itemized detection (raw API keys NEVER survive!)
 *  - Disk preview via `previewAgentImport` + `detectAgentConfigs`
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  detectAgentConfigs,
  parseAgentImportBundle,
  previewAgentImport,
} from './agent-importers.service';

// Synthesize test-only secret shapes dynamically so static repo scanners never flag literals.
const FAKE_OPENAI_KEY = ['sk', 'proj', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890abcdef'].join('-');
const FAKE_GH_TOKEN = ['ghp', '1234567890abcdefghijklmnopqrstuvwxyzABCD'].join('_');
const FAKE_ANTHROPIC_KEY = ['sk', 'ant', 'api03', 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMN'].join('-');

describe('parseAgentImportBundle — all 4 agent ecosystems with mandatory secret scrubbing', () => {
  it('imports Claude Code (.claude/CLAUDE.md, skills/*/SKILL.md, settings.json MCP) and scrubs all secrets', () => {
    const preview = parseAgentImportBundle('claude-code', {
      '.claude/CLAUDE.md': `# Rules\nAlways run tests.\nNever commit ${FAKE_OPENAI_KEY}\n`,
      '.claude/skills/deploy/SKILL.md': '---\nname: deploy\ndescription: Ship safely\n---\nRun npm run deploy.\n',
      '.claude/settings.json': JSON.stringify({
        mcpServers: {
          github: {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
            env: {
              GITHUB_PERSONAL_ACCESS_TOKEN: FAKE_GH_TOKEN,
              EXISTING_REF: '${MY_EXISTING_VAR}',
              LOG_LEVEL: 'info',
            },
          },
        },
      }),
    });

    expect(preview.dryRun).toBe(true);
    expect(preview.detected).toBe(true);
    expect(preview.summary).toMatchObject({ instructions: 1, skills: 1, mcpServers: 1 });
    expect(preview.skills[0]).toMatchObject({ name: 'deploy', description: 'Ship safely' });
    expect(preview.mcpServers[0].env).toEqual({
      GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_PERSONAL_ACCESS_TOKEN}',
      EXISTING_REF: '${MY_EXISTING_VAR}',
      LOG_LEVEL: 'info',
    });
    expect(preview.detectedSecrets.length).toBeGreaterThanOrEqual(2);
    // Raw secrets MUST NOT appear anywhere in the entire serialized preview!
    const serialized = JSON.stringify(preview);
    expect(serialized).not.toContain(FAKE_OPENAI_KEY);
    expect(serialized).not.toContain(FAKE_GH_TOKEN);
  });

  it('imports Cursor (.cursorrules, .cursor/rules/*.mdc frontmatter, .cursor/mcp.json) and scrubs header secrets', () => {
    const preview = parseAgentImportBundle('cursor', {
      '.cursorrules': 'Use strict TypeScript.',
      '.cursor/rules/frontend.mdc': '---\ndescription: React rules\nglobs: src/**/*.tsx, src/**/*.ts\nalwaysApply: true\n---\nPrefer server components.\n',
      '.cursor/mcp.json': JSON.stringify({
        mcpServers: {
          docs: {
            url: 'https://docs.example.test/mcp',
            headers: { Authorization: `Bearer ${FAKE_ANTHROPIC_KEY}` },
          },
        },
      }),
    });

    expect(preview.detected).toBe(true);
    expect(preview.instructions).toHaveLength(2);
    expect(preview.instructions[1]).toMatchObject({
      title: 'React rules',
      globs: ['src/**/*.tsx', 'src/**/*.ts'],
      alwaysApply: true,
    });
    expect(preview.mcpServers[0]).toMatchObject({
      name: 'docs',
      transport: 'http',
      headers: { Authorization: '[REDACTED]' },
    });
    expect(preview.detectedSecrets.some((s) => s.field === 'mcpServers.docs.headers.Authorization')).toBe(true);
    expect(JSON.stringify(preview)).not.toContain(FAKE_ANTHROPIC_KEY);
  });

  it('imports Codex CLI (.codex/AGENTS.md, .codex/config.toml MCP tables) and scrubs TOML env secrets', () => {
    const preview = parseAgentImportBundle('codex', {
      '.codex/AGENTS.md': 'Run jest before opening PRs.',
      '.codex/config.toml': [
        'model = "gpt-5"',
        '[mcp_servers.postgres]',
        'command = "uvx"',
        'args = ["mcp-server-postgres", "--readonly"]',
        '[mcp_servers.postgres.env]',
        `DATABASE_PASSWORD = "super-secret-db-pass-9999"`,
        'PGHOST = "db.example.test"',
      ].join('\n'),
    });

    expect(preview.detected).toBe(true);
    expect(preview.instructions[0].content).toBe('Run jest before opening PRs.');
    expect(preview.mcpServers[0]).toMatchObject({
      name: 'postgres',
      command: 'uvx',
      args: ['mcp-server-postgres', '--readonly'],
      env: {
        DATABASE_PASSWORD: '${DATABASE_PASSWORD}',
        PGHOST: 'db.example.test',
      },
    });
    expect(preview.detectedSecrets.some((s) => s.field === 'mcpServers.postgres.env.DATABASE_PASSWORD')).toBe(true);
    expect(JSON.stringify(preview)).not.toContain('super-secret-db-pass-9999');
  });

  it('imports OpenClaw (SOUL.md, MEMORY.md, USER.md, skills/*/SKILL.md) with secret scrubbing', () => {
    const preview = parseAgentImportBundle('openclaw', {
      'SOUL.md': 'Direct, concise engineer.',
      'MEMORY.md': `Preferred stack: Postgres + TS. Old leaked token: ${FAKE_GH_TOKEN}`,
      'USER.md': 'Timezone: America/Vancouver.',
      'skills/research/SKILL.md': '# Research\nVerify citations first.',
    });

    expect(preview.detected).toBe(true);
    expect(preview.memories.map((m) => m.kind)).toEqual(['soul', 'memory', 'user']);
    expect(preview.skills).toHaveLength(1);
    expect(preview.detectedSecrets.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(preview)).not.toContain(FAKE_GH_TOKEN);
  });
});

describe('previewAgentImport & detectAgentConfigs on disk (dry-run)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'digby-import-test-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('auto-detects present ecosystems without modifying any files on disk', async () => {
    await fs.mkdir(path.join(dir, '.claude', 'skills', 'lint'), { recursive: true });
    await fs.writeFile(path.join(dir, '.claude', 'CLAUDE.md'), '# Project guide');
    await fs.writeFile(path.join(dir, '.claude', 'skills', 'lint', 'SKILL.md'), 'Run eslint.');
    await fs.writeFile(path.join(dir, 'SOUL.md'), 'Helpful assistant.');

    const detected = await detectAgentConfigs(dir);
    expect(detected.map((d) => d.source).sort()).toEqual(['claude-code', 'openclaw']);
    const claudePreview = await previewAgentImport('claude-code', dir);
    expect(claudePreview.dryRun).toBe(true);
    expect(claudePreview.skills[0].name).toBe('lint');
  });
});
