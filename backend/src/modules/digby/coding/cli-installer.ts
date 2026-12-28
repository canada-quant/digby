/**
 * Self-hosted CLI installer script generator (`GET /api/digby/coding/cli/install.sh`).
 *
 * Serves a hardened POSIX `#!/bin/sh` (`set -eu`) installer pre-pointed at this
 * Digby instance so self-hosters can install `@digby/cli` in one command:
 *
 *   curl -fsSL https://digby.example.com/api/digby/coding/cli/install.sh | sh
 *
 * Pure leaf (zero DB/Redis/env-boot imports): validates every interpolated value
 * strictly against tight allowlists so shell injection is structurally impossible.
 */

import type { Request, Response } from 'express';

export const DEFAULT_CLI_REPO_URL = 'https://github.com/canada-quant/digby.git';
export const DEFAULT_CLI_REPO_REF = 'main';

const SAFE_ORIGIN_RE = /^https?:\/\/[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?::\d{1,5})?$/;
const SAFE_NPM_PKG_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const SAFE_REPO_URL_RE = /^https:\/\/[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?::\d{1,5})?\/[A-Za-z0-9._/-]{1,200}$/;
const SAFE_REPO_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;

/** Strictly validate an http(s) origin (scheme + host + optional port, no path or shell chars). Pure. */
export function sanitizeCliOrigin(raw: string | undefined | null): string | null {
  const s = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!s || /[`$"'\\;\s<>|&(){}]/.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    const origin = u.origin;
    return SAFE_ORIGIN_RE.test(origin) ? origin : null;
  } catch {
    return null;
  }
}

/** Resolve this instance's public origin for the installer's `digby login --url` hint. Pure. */
export function resolveCliInstallOrigin(
  req?: { protocol?: string; get?: (h: string) => string | undefined },
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const pub = sanitizeCliOrigin(env.SELFHOST_PUBLIC_URL);
  if (pub) return pub;
  const firstFrontend = String(env.FRONTEND_URL ?? '').split(',')[0]?.trim();
  const fe = sanitizeCliOrigin(firstFrontend);
  if (fe) return fe;
  if (req && typeof req.get === 'function') {
    const host = String(req.get('host') ?? '').trim();
    const proto = req.protocol === 'https' ? 'https' : 'http';
    if (host) return sanitizeCliOrigin(`${proto}://${host}`);
  }
  return null;
}

/** Resolve safe npm package, git repository URL, and git ref from env. Pure. */
export function resolveCliInstallConfig(env: NodeJS.ProcessEnv = process.env): {
  npmPackage: string | null;
  repoUrl: string;
  repoRef: string;
} {
  const rawPkg = String(env.DIGBY_CLI_NPM_PACKAGE ?? '').trim();
  const npmPackage = rawPkg.length <= 214 && SAFE_NPM_PKG_RE.test(rawPkg) ? rawPkg : null;

  const rawRepo = String(env.DIGBY_CLI_REPO_URL ?? '').trim();
  const repoUrl = rawRepo && !rawRepo.includes('..') && SAFE_REPO_URL_RE.test(rawRepo)
    ? rawRepo
    : DEFAULT_CLI_REPO_URL;

  const rawRef = String(env.DIGBY_CLI_REPO_REF ?? '').trim();
  const repoRef = rawRef && !rawRef.includes('..') && SAFE_REPO_REF_RE.test(rawRef)
    ? rawRef
    : DEFAULT_CLI_REPO_REF;

  return { npmPackage, repoUrl, repoRef };
}

export interface CliInstallScriptOptions {
  origin: string | null;
  npmPackage: string | null;
  repoUrl: string;
  repoRef: string;
}

/** Render a hardened POSIX `#!/bin/sh` installer script for `@digby/cli`. Pure. */
export function renderCliInstallScript(opts: CliInstallScriptOptions): string {
  const origin = opts.origin ? sanitizeCliOrigin(opts.origin) : null;
  const npmPackage = opts.npmPackage && opts.npmPackage.length <= 214 && SAFE_NPM_PKG_RE.test(opts.npmPackage)
    ? opts.npmPackage
    : null;
  const repoUrl = !opts.repoUrl.includes('..') && SAFE_REPO_URL_RE.test(opts.repoUrl)
    ? opts.repoUrl
    : DEFAULT_CLI_REPO_URL;
  const repoRef = !opts.repoRef.includes('..') && SAFE_REPO_REF_RE.test(opts.repoRef)
    ? opts.repoRef
    : DEFAULT_CLI_REPO_REF;

  const loginHint = origin
    ? `  digby login --url '${origin}'`
    : `  digby login --url https://your-digby-instance`;

  const installBlock = npmPackage
    ? [
        `echo "Installing ${npmPackage} via npm..."`,
        `npm install -g '${npmPackage}'`,
      ].join('\n')
    : [
        `INSTALL_HOME="\${DIGBY_CLI_HOME:-\$HOME/.local/share/digby-cli}"`,
        `BIN_DIR="\${DIGBY_BIN_DIR:-\$HOME/.local/bin}"`,
        `REPO_URL='${repoUrl}'`,
        `REPO_REF='${repoRef}'`,
        ``,
        `if ! command -v git >/dev/null 2>&1; then`,
        `  echo "Error: git is required to install @digby/cli from source." >&2`,
        `  exit 1`,
        `fi`,
        ``,
        `mkdir -p "$(dirname "$INSTALL_HOME")" "$BIN_DIR"`,
        `if [ -d "$INSTALL_HOME/.git" ]; then`,
        `  echo "Updating Digby CLI source in $INSTALL_HOME..."`,
        `  git -C "$INSTALL_HOME" fetch --depth 1 origin "$REPO_REF"`,
        `  git -C "$INSTALL_HOME" checkout -f FETCH_HEAD`,
        `else`,
        `  echo "Cloning Digby CLI source into $INSTALL_HOME..."`,
        `  rm -rf "$INSTALL_HOME"`,
        `  git clone --depth 1 --branch "$REPO_REF" "$REPO_URL" "$INSTALL_HOME"`,
        `fi`,
        ``,
        `echo "Building @digby/cli..."`,
        `npm --prefix "$INSTALL_HOME/packages/digby-cli" ci --ignore-scripts`,
        `npm --prefix "$INSTALL_HOME/packages/digby-cli" run build`,
        `chmod +x "$INSTALL_HOME/packages/digby-cli/dist/cli.js"`,
        `ln -sf "$INSTALL_HOME/packages/digby-cli/dist/cli.js" "$BIN_DIR/digby"`,
        ``,
        `case ":\${PATH:-}:" in`,
        `  *":$BIN_DIR:"*) ;;`,
        `  *) echo "Add $BIN_DIR to your PATH (e.g. export PATH=\\"$BIN_DIR:\\$PATH\\")" ;;`,
        `esac`,
      ].join('\n');

  return [
    `#!/bin/sh`,
    `set -eu`,
    ``,
    `# Digby CLI installer — generated by your Digby instance`,
    `if ! command -v node >/dev/null 2>&1; then`,
    `  echo "Error: Node.js 20 or newer is required." >&2`,
    `  exit 1`,
    `fi`,
    `NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"`,
    `if [ "$NODE_MAJOR" -lt 20 ]; then`,
    `  echo "Error: Node.js 20 or newer is required (found v$(node -v))." >&2`,
    `  exit 1`,
    `fi`,
    ``,
    installBlock,
    ``,
    `echo ""`,
    `echo "Digby CLI installed! Next steps:"`,
    `echo "${loginHint}"`,
    `echo "  digby code --local"`,
    ``,
  ].join('\n');
}

/** Express handler for GET /coding/cli/install.sh. */
export function serveCliInstallScript(req: Request, res: Response): void {
  const origin = resolveCliInstallOrigin(req);
  const cfg = resolveCliInstallConfig();
  const script = renderCliInstallScript({ origin, ...cfg });
  res.setHeader('Content-Type', 'text/x-shellscript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.status(200).send(script);
}
