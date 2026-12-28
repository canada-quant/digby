#!/usr/bin/env node
/**
 * sync-help-docs — copies the CURATED ALLOWLIST of user/operator-facing docs
 * from the repo (docs/, apps/macos/, agents/macos/) into frontend/content/help/
 * and writes manifest.json (slug, title, description, category, source,
 * filename, headings) that the /help route renders.
 *
 * Why committed copies: the frontend Docker build context is frontend/ only
 * (see frontend/Dockerfile `COPY . .`), so repo-root docs/ is unavailable at
 * image build time. Generated-but-committed is the accepted pattern — re-run
 * this script whenever a source doc changes:
 *
 *   cd frontend && npm run sync-help-docs
 *
 * Internal ops runbooks (BACKUPS.md, REMOTE_OPS.md, fleet/incident notes…) are
 * deliberately NOT in the allowlist.
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FRONTEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(FRONTEND_ROOT, '..');
const OUT_DIR = path.join(FRONTEND_ROOT, 'content', 'help');

/** @type {{source: string, slug: string, category: string, description: string}[]} */
const ALLOWLIST = [
  {
    source: 'docs/SELF_HOST.md',
    slug: 'self-host',
    category: 'Self-hosting & Digby Edge',
    description: 'Run the full Digby stack on your own machine or server with Docker Compose.',
  },
  // Roadmap SEC-5: the one-container edition. Allowlisted because the setup
  // checklist's Digby Lite rows link to /help/digby-lite (backend lite/edition.ts
  // LITE_HELP) and docs/SELF_HOST.md cross-links it.
  {
    source: 'docs/DIGBY_LITE.md',
    slug: 'digby-lite',
    category: 'Self-hosting & Digby Edge',
    description: 'Run all of Digby in one container with one volume: what is in and out, the few settings, backups, upgrades, and moving to the full stack.',
  },
  // Self-Hosted release audit L5 (todo 3c01f38c): the per-role required vs
  // optional matrix. Allowlisted because docs/SELF_HOST.md and
  // docs/DIGBY_MCP.md both cross-link to it — an un-allowlisted target renders
  // as plain text in /help, so the operator sees a dead "see X" with no link.
  // Every cell cites the code that proves it; unproven cells say UNPROVEN.
  //
  // NOTE: comments live OUTSIDE these object literals. frontend/lib/help-sync.test.ts
  // parses this allowlist with /\{\s*source:\s*'…'/ — a comment between `{` and
  // `source:` makes the entry invisible to it (the mirror then looks orphaned).
  {
    source: 'docs/SELFHOST_REQUIRED_VS_OPTIONAL.md',
    slug: 'selfhost-required-vs-optional',
    category: 'Self-hosting & Digby Edge',
    description: 'What a Self-Hosted Digby needs: required vs optional, per role — every model seat, pgvector, Redis, object storage, Bright Data, Google OAuth and digby-mcp, verified from code.',
  },
  // L5: operator-owned Bright Data configuration, custody, redaction and the
  // explicit non-fatal degradation path. Cross-linked from DIGBY_MCP.md and
  // from the SELF_HOST.md web-search section.
  {
    source: 'docs/SELFHOST_BRIGHTDATA_OPERATOR_GUIDE.md',
    slug: 'selfhost-brightdata',
    category: 'Self-hosting & Digby Edge',
    description: 'Configure Bright Data on your own Self-Hosted instance: your own account and key, encrypted custody, what redaction does and does not cover, and exactly how search degrades when unset.',
  },
  {
    source: 'docs/DIGBY_EDGE_TESTING.md',
    slug: 'edge-testing',
    category: 'Self-hosting & Digby Edge',
    description: 'End-to-end testing guide for the cloud↔edge instance tunnel: pairing, presence, proxied browsing, and messaging.',
  },
  {
    source: 'docs/IMESSAGE_AGENT.md',
    slug: 'imessage-agent',
    category: 'iMessage & macOS',
    description: 'Architecture and runbook for the paired-Mac iMessage bridge (read/send iMessages, browser and screen control).',
  },
  {
    source: 'agents/macos/README.md',
    slug: 'imessage-agent-install',
    category: 'iMessage & macOS',
    description: 'Install the Digby iMessage agent on your own Mac and pair it with your account.',
  },
  {
    source: 'apps/macos/README.md',
    slug: 'macos-app',
    category: 'iMessage & macOS',
    description: 'The native Digby macOS desktop app — a signed WKWebView wrapper around digby.ai.',
  },
  {
    source: 'docs/DIGBY_MCP.md',
    slug: 'digby-mcp',
    category: 'Platform & Integrations',
    description: 'Drive the Digby platform as MCP tools from any MCP-capable client or agent.',
  },
  {
    source: 'docs/DIGBY_PLATFORM_API.md',
    slug: 'platform-api',
    category: 'Platform & Integrations',
    description: 'External REST API and scoped agent tokens for chats, coding sessions, schedules, and fleet automation.',
  },
  {
    source: 'docs/DIGBY_CODE_CLI.md',
    slug: 'digby-code-cli',
    category: 'Platform & Integrations',
    description: 'Use Digby Code from your terminal with the digby CLI: install, log in with an agent token, approve inline, and work on a local checkout safely.',
  },
  {
    source: 'docs/api-reference.md',
    slug: 'api-reference',
    category: 'Platform & Integrations',
    description: 'Backend REST API reference: authentication, chats, messages, and core endpoints.',
  },
  {
    source: 'docs/MICROSOFT_365.md',
    slug: 'microsoft-365',
    category: 'Platform & Integrations',
    description: 'Connect Outlook mail and calendar, Teams, OneDrive and SharePoint: the Entra ID app registration, redirect URI, least-privilege scopes per feature, admin consent, per-feature toggles, approval rules and the sovereign-profile note.',
  },
  // Roadmap AGT-7: the connector catalogue (built-ins, one-click MCP servers,
  // air-gap mode, the local demand log, computer control for apps with no
  // connector) and the self-hosted automation bridge. docs/SELF_HOST.md links both.
  {
    source: 'docs/CONNECTORS.md',
    slug: 'connectors',
    category: 'Platform & Integrations',
    description: 'Everything Digby connects to: the searchable catalogue and its statuses, the vetted one-click MCP servers, local servers, air-gap mode, requesting a connector, and computer control for apps without one.',
  },
  // Roadmap AGT-8: permission-aware sync of Microsoft 365 / Google Drive work
  // files. Linked from docs/SELF_HOST.md (Integrations) and from the
  // "Sync my files" / Work sources surfaces.
  {
    source: 'docs/WORK_SYNC.md',
    slug: 'work-sync',
    category: 'Platform & Integrations',
    description: 'Sync your OneDrive, SharePoint and Google Drive files so Digby can answer from them — with each file’s sharing kept and checked on every search: scopes and consent, who can see what, revocation timing, limits and air-gap mode.',
  },
  {
    source: 'docs/AUTOMATION_BRIDGE.md',
    slug: 'automation-bridge',
    category: 'Platform & Integrations',
    description: 'Bridge Digby to the n8n or Node-RED you already run: each flow becomes a tool, arguments are validated, read-only is declared, and every call follows your approval rules.',
  },
  {
    source: 'docs/INBOUND_CHANNELS.md',
    slug: 'inbound-channels',
    category: 'Platform & Integrations',
    description: 'Message Digby from Slack, Discord, WhatsApp, email and iMessage: pairing, the safety model, provider setup (Slack app, Discord interactions, Meta webhook, Postfix / SES / Mailgun relays) and what was verified.',
  },
  {
    source: 'docs/TEAMS_BOT.md',
    slug: 'teams-bot',
    category: 'Platform & Integrations',
    description: 'Set up the Microsoft Teams bot so agents can work in Teams channels: the Azure Bot registration, the three environment variables, the app manifest template, how Digby checks Bot Framework tokens, and what was not tested live.',
  },
  {
    source: 'docs/PLUGINS.md',
    slug: 'plugins',
    category: 'Platform & Integrations',
    description: 'Instance plugins: hooks before and after tool and model calls, declarative tools, the package format and the trust model — installed and enabled by the admin.',
  },
  {
    source: 'docs/WORKSPACES.md',
    slug: 'workspaces',
    category: 'Platform & Integrations',
    description: 'Workspace targets: run coding sessions in Docker, on an SSH host, in a Kubernetes cluster or on a remote Digby runner — plus network-off for untrusted repositories and gVisor / Kata sandbox runtimes.',
  },
  {
    source: 'docs/DEPTH_AND_DIG_DEEPER.md',
    slug: 'depth',
    category: 'Using Digby',
    description: 'How deep Digby thinks per message: the Checked / Updated pill, "Dig deeper", and why there is no depth setting.',
  },
  {
    source: 'docs/INLINE_CHARTS.md',
    slug: 'charts-in-chat',
    category: 'Using Digby',
    description: 'Ask for a graph and get a real chart inline in the answer — the supported visual set, the spec schema, and the safe fallbacks.',
  },
  {
    source: 'docs/INLINE_STATCARDS.md',
    slug: 'stat-cards-in-chat',
    category: 'Using Digby',
    description: 'Run RPG combat and character sheets inline in the chat — colour HP/resource bars, stat tiles, and action buttons that send their label as your next message.',
  },
  {
    source: 'docs/CODE_INTERPRETER.md',
    slug: 'code-interpreter',
    category: 'Using Digby',
    description: 'Python in chat: Digby runs code in a private, offline sandbox to analyse your whole files, draw charts, convert files and calculate exactly — what the Ran Python card shows, the limits, and the admin switch.',
  },
  {
    source: 'docs/ASKING_BIGGER.md',
    slug: 'asking-bigger',
    category: 'Using Digby',
    description: 'Ask for the outcome, not the task: altitude, depth, and range — three ways to get more from every prompt, a meta-prompt that upgrades any ask, saved prompts you insert with / in any chat, and skills Digby loads when a task matches.',
  },
  {
    source: 'docs/VOICE.md',
    slug: 'voice',
    category: 'Using Digby',
    description: 'Talk to Digby: the mic button, Read aloud, and hands-free voice — a spoken back-and-forth you can interrupt, and exactly what audio leaves your browser.',
  },
  {
    source: 'docs/APPROVALS.md',
    slug: 'approvals',
    category: 'Using Digby',
    description: 'Choose when Digby acts for you, asks first, or hands the last step to you: per-action Allow / Ask / Hand off, rules in plain words, the content check before public posts, and what a rule can never loosen.',
  },
  {
    source: 'docs/BROWSER_AGENT.md',
    slug: 'browser-agent',
    category: 'Using Digby',
    description: 'When a site gets in the way: sign in with the private form (Digby never sees it), save and reuse logins with your OK, take over the live browser yourself, and what happens when a site blocks cloud browsers.',
  },
  // F1 (owner 2026-11-22, "everything is a chat"): ONE user guide replaces the Assistants and Agents pages.
  {
    source: 'docs/CHAT_CAPABILITIES.md',
    slug: 'chat-capabilities',
    category: 'Using Digby',
    description: 'Everything is a chat: start from a template or save one, let people reach a chat from Slack, Teams or a meeting, let it watch your inbox and calendar, share it with your team, and pause its background work — all in the chat side panel under Settings.',
  },
  {
    source: 'docs/FOLDERS_AND_WORKSPACES.md',
    slug: 'folders-and-workspaces',
    category: 'Using Digby',
    description: 'Organize chats with folders, link zero or many repositories, mount cross-repo checkouts on demand with mount_repo, pick an autonomy mode, and isolate folder memory.',
  },
  {
    source: 'docs/MEETINGS.md',
    slug: 'meetings',
    category: 'Using Digby',
    description: 'Send an agent to a Google Meet, Zoom or Teams meeting (or let it join from your calendar): it announces itself, takes notes from the live captions, answers questions in the meeting chat, leaves on "Digby leave", and posts a summary with action items — plus what it needs, platform caveats and sovereign notes.',
  },
  {
    source: 'docs/BROWSERS.md',
    slug: 'browsers',
    category: 'Using Digby',
    description: 'Supported browsers, and what to do when Digby does not load or sign you in: Microsoft Edge Enhanced security, Tracking prevention, extensions and private windows.',
  },
  // SUP-7: phone calls and texts — agents' and people's Digby numbers (Twilio / Telnyx).
  {
    source: 'docs/TELEPHONY.md',
    slug: 'telephony',
    category: 'Using Digby',
    description: 'Give an agent a Canadian phone number: it answers your texts and calls and those of people you allow, says it is an AI and that calls are transcribed, takes voicemail, and calls or texts someone only after you approve — with STOP handling, quiet hours, caps and the provider setup.',
  },
  // CHAT-15: the Notes workspace — notes Digby edits in place, attached to chats.
  {
    source: 'docs/NOTES.md',
    slug: 'notes',
    category: 'Using Digby',
    description: 'Keep markdown notes that Digby can read and edit in place: attach a note to a chat, review every edit in its history and undo it, and what scheduled runs, ghost chats and shared chats can and cannot do with your notes.',
  },
  // SUP-8: the mobile app (agents, inbox, notifications, widgets, Shortcuts, self-host).
  {
    source: 'docs/MOBILE.md',
    slug: 'mobile',
    category: 'Using Digby',
    description: 'Digby on iOS and Android: your agents, the inbox with approvals behind Face ID or a passcode, per-agent notifications with quiet hours and previews off by default, home-screen widgets, Shortcuts and Siri, and pointing the app at a self-hosted Digby.',
  },
  {
    source: 'docs/SHARED_CHATS.md',
    slug: 'shared-chats',
    category: 'Using Digby',
    description: 'Invite people on your Digby into a live conversation as participants or viewers: live messages and presence, who wrote what, and exactly what Digby can use — and who approves — when someone else starts it.',
  },
  {
    source: 'docs/GHOST_MODE.md',
    slug: 'ghost-mode',
    category: 'Using Digby',
    description: 'Per-conversation ghost mode: route a chat through the admin’s private endpoint and keep it out of memory and learning.',
  },
  {
    source: 'docs/OBSERVABILITY.md',
    slug: 'observability',
    category: 'Self-hosting & Digby Edge',
    description: 'Export traces, metrics and logs to an OpenTelemetry Collector (Grafana / Tempo) and model calls to a self-hosted Langfuse — privacy defaults and sovereign behaviour.',
  },
  // ENG-17: the admin's guide to training-trajectory export (the instance switch, per-person opt-in, what is
  // redacted, the JSONL format and reward labels). Linked from Admin → Settings → Training data and Profile.
  {
    source: 'docs/TRAINING_TRAJECTORIES.md',
    slug: 'training-trajectories',
    category: 'Self-hosting & Digby Edge',
    description: 'Export finished runs as training trajectories for your own models: the instance switch, per-person opt-in, what is redacted, the digby-trajectory/1 format, reward labels and the reward formula — all on your instance.',
  },
  {
    source: 'docs/LDAP.md',
    slug: 'ldap',
    category: 'Self-hosting & Digby Edge',
    description: 'Let people sign in with their LDAP or Active Directory account: OpenLDAP and AD examples, TLS and CA bundles, admin and allowed groups, how accounts are created and linked, and troubleshooting.',
  },
  // SEC-8: choosing English or French (and how Digby answers), plus the
  // developer guide to adding strings and languages.
  {
    source: 'docs/I18N.md',
    slug: 'languages',
    category: 'Using Digby',
    description: 'Use Digby in English or Canadian French: choose your language, how Digby picks it and answers in it, and how to add a string or a language.',
  },
];

// GitHub-style heading slug (github-slugger parity: punctuation stripped,
// spaces → hyphens ONE-FOR-ONE) — keep in sync with the identical helper in
// frontend/lib/help-links.ts (both derive anchor ids from headings).
function slugifyHeading(text) {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/ /g, '-');
}

// Strip inline markdown (links, emphasis, code ticks) for the plain-text
// heading/search forms.
function plainText(md) {
  return md
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .trim();
}

function extractTitle(markdown, fallback) {
  const m = markdown.match(/^#\s+(.+)$/m);
  return m ? plainText(m[1]) : fallback;
}

// h2/h3 headings outside code fences — powers the /help search index and
// deep links (/help/<slug>#<id>).
function extractHeadings(markdown) {
  const headings = [];
  let inFence = false;
  for (const line of markdown.split('\n')) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const m = line.match(/^(#{2,3})\s+(.+)$/);
    if (m) {
      const text = plainText(m[2]);
      headings.push({ depth: m[1].length, text, id: slugifyHeading(text) });
    }
  }
  return headings;
}

// Warn about relative .md links whose target is not in the allowlist — those
// render as plain (unlinked) text in the app, so the curator should notice.
function findUnresolvedDocLinks(markdown, selfSource, allowlistedSources) {
  const unresolved = [];
  const linkRe = /\]\(([^)\s]+)\)/g;
  let m;
  while ((m = linkRe.exec(markdown)) !== null) {
    const href = m[1].split('#')[0];
    if (!/\.md$/i.test(href)) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')) continue; // external
    // Resolve against the source file's directory (same rule as the
    // /help renderer's rewriteDocHref in lib/help-links.ts).
    const base = path.posix.dirname(selfSource);
    const repoRel = href.startsWith('/')
      ? href.slice(1)
      : path.posix.normalize(path.posix.join(base, href));
    const asRepoRel = path.posix.normalize(href);
    if (!allowlistedSources.has(repoRel) && !allowlistedSources.has(asRepoRel)) {
      unresolved.push(href);
    }
  }
  return unresolved;
}

function main() {
  const allowlistedSources = new Set(ALLOWLIST.map((d) => d.source));
  rmSync(OUT_DIR, { recursive: true, force: true });
  mkdirSync(OUT_DIR, { recursive: true });

  const docs = [];
  let warned = false;
  for (const entry of ALLOWLIST) {
    const abs = path.join(REPO_ROOT, entry.source);
    let markdown;
    try {
      markdown = readFileSync(abs, 'utf8');
    } catch {
      console.error(`✗ missing source doc: ${entry.source}`);
      process.exitCode = 1;
      continue;
    }
    const filename = `${entry.slug}.md`;
    writeFileSync(path.join(OUT_DIR, filename), markdown);
    docs.push({
      slug: entry.slug,
      title: extractTitle(markdown, entry.slug),
      description: entry.description,
      category: entry.category,
      source: entry.source,
      filename,
      headings: extractHeadings(markdown),
    });
    for (const href of findUnresolvedDocLinks(markdown, entry.source, allowlistedSources)) {
      console.warn(`  ⚠ ${entry.source}: relative doc link not in allowlist (renders unlinked): ${href}`);
      warned = true;
    }
  }

  const manifest = { generatedAt: new Date().toISOString(), docs };
  writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(`✓ synced ${docs.length} help docs → ${path.relative(REPO_ROOT, OUT_DIR)}/ (+ manifest.json)`);
  if (warned) console.log('  (warnings above are informational — unresolved .md links render as plain text)');
}

main();
