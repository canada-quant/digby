/**
 * AGT-8 test fixture — the PGlite Postgres server, run as a CHILD PROCESS by
 * work-sync.testkit.ts. PGlite loads its extensions with a dynamic import(),
 * which jest's module VM refuses without --experimental-vm-modules, so the
 * database lives outside the test runtime and the tests reach it the way the
 * app reaches Postgres: Prisma over the wire protocol (PGlite's socket server).
 *
 * argv[2] = a file of SQL to apply before serving (stub tables + the real
 * migration). Prints `READY <host:port>` once listening; exits when stdin closes.
 * Test-only.
 */
const { readFileSync } = require('fs');
const { PGlite } = require('@electric-sql/pglite');
const { vector } = require('@electric-sql/pglite/vector');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');

(async () => {
  const pg = new PGlite({ extensions: { vector } });
  await pg.exec(readFileSync(process.argv[2], 'utf8'));
  const server = new PGLiteSocketServer({ db: pg, port: 0, host: '127.0.0.1', maxConnections: 20 });
  await server.start();
  process.stdout.write(`READY ${server.getServerConn()}\n`);
  const stop = async () => {
    try { await server.stop(); } catch { /* exiting */ }
    try { await pg.close(); } catch { /* exiting */ }
    process.exit(0);
  };
  process.stdin.on('end', stop);
  process.stdin.on('close', stop);
  process.on('SIGTERM', stop);
  process.stdin.resume();
})().catch((err) => {
  process.stderr.write(`PGLITE_FAILED ${err && err.message ? err.message : err}\n`);
  process.exit(1);
});
