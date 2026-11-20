// Make the compiled entry executable (npm also sets the bit for `bin` on
// install; this keeps `node dist/cli.js` and `./dist/cli.js` working from a
// checkout too). No dependencies — Node built-ins only.
import { chmodSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const entry = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
if (!existsSync(entry)) {
  console.error(`postbuild: ${entry} is missing — did tsc fail?`);
  process.exit(1);
}
chmodSync(entry, 0o755);
