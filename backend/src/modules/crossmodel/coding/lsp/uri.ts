/**
 * file:// URI ↔ local path (ENG-13). Servers re-encode URIs in their own way
 * (vscode-uri, Python's pathlib), so anything keyed by document compares the
 * DECODED path, never the raw URI string.
 *
 * Pure leaf: path only.
 */

import * as path from 'path';

/** file:// URI → absolute local path, or null for any other scheme / a remote host. */
export function fileUriToPath(uri: string): string | null {
  if (typeof uri !== 'string' || !/^file:\/\//i.test(uri)) return null;
  try {
    const u = new URL(uri);
    if (u.host && u.host !== 'localhost') return null;
    return path.resolve(decodeURIComponent(u.pathname));
  } catch {
    return null;
  }
}

/** Absolute local path → file:// URI, percent-encoded per segment (the shape servers emit). */
export function pathToFileUri(abs: string): string {
  return 'file://' + path.resolve(abs).split('/').map((seg) => encodeURIComponent(seg)).join('/');
}

/** The comparison key for a document URI: its decoded path, or the raw string for a non-file URI. */
export function documentKey(uri: string): string {
  return fileUriToPath(uri) ?? String(uri);
}
