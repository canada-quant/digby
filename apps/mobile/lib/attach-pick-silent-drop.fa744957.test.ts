/**
 * Ticket fa744957 — a photo picked on the phone could vanish without a word.
 *
 * appendPickedAsset used to `return` when the picker handed back an asset with
 * no base64/uri: no chip, no alert, and the next send went out as text only.
 * It now reports whether it staged, and every picker alerts with
 * `photoUnreadable` for what it dropped. Source pin, run with
 * `node --import tsx --test lib/attach-pick-silent-drop.fa744957.test.ts`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

const src = readFileSync(fileURLToPath(new URL('../components/FrontierWorkspace.tsx', import.meta.url)), 'utf8');
const en = readFileSync(fileURLToPath(new URL('./i18n/en-CA.ts', import.meta.url)), 'utf8');
const fr = readFileSync(fileURLToPath(new URL('./i18n/fr-CA.ts', import.meta.url)), 'utf8');

test('fa744957: appendPickedAsset reports a dropped asset instead of silently returning', () => {
  assert.match(src, /if \(!asset\.base64 \|\| !asset\.uri\) return false;/);
  assert.match(src, /base64: asset\.base64!,\s*\},\s*\]\);\s*return true;/);
});

test('fa744957: every image picker alerts on what it dropped', () => {
  assert.match(src, /const dropped = result\.assets\.filter\(\(a\) => !appendPickedAsset\(a\)\)\.length;/);
  assert.match(src, /if \(dropped > 0\) Alert\.alert\(t\('attach'\), t\('photoUnreadable', \{ count: dropped \}\)\);/);
  assert.match(src, /if \(!appendPickedAsset\(result\.assets\[0\]\)\) Alert\.alert\(t\('attach'\), t\('photoUnreadable', \{ count: 1 \}\)\);/);
});

test('fa744957: the file picker counts unreadable files and alerts too', () => {
  assert.match(src, /if \(!b64\) \{ unreadable \+= 1; continue; \}/);
  assert.match(src, /if \(unreadable > 0\) \{\s*Alert\.alert\(t\('attach'\), t\('fileUnreadable', \{ count: unreadable \}\)\);/);
});

test('fa744957: fileUnreadable (documents are not "photos") exists in both catalogs', () => {
  assert.match(en, /fileUnreadable: \{ one: 'The file could not be read/);
  assert.match(fr, /fileUnreadable: \{ one: 'Le fichier n’a pas pu être lu/);
});

test('fa744957: photoUnreadable exists in both catalogs', () => {
  assert.match(en, /photoUnreadable: \{ one: 'The photo could not be read/);
  assert.match(fr, /photoUnreadable: \{ one: 'La photo n’a pas pu être lue/);
});
