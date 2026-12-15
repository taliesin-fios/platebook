#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * Browser suites: the built client, served by a fresh server-rs, driven by
 * Playwright at phone width in a US time zone.
 *
 *   node tests/e2e/run.mjs        (root: npm run test:e2e)
 *
 * 1. builds the client (skip with E2E_SKIP_CLIENT_BUILD=1) and server-rs,
 * 2. creates a throwaway Postgres database (psql must be on the PATH),
 * 3. starts server-rs on a free port serving client/dist, with no mail
 *    transport, manual payments and no AI key (tests never reach the outside),
 * 4. runs `playwright test` with E2E_BASE_URL pointing at it,
 * 5. stops the server and drops the database.
 *
 * Env: PARITY_ADMIN_DATABASE_URL (a user that may CREATE DATABASE; default
 * postgres://postgres@localhost:5432/postgres), PARITY_KEEP_DB=1 to keep it.
 * Extra arguments go to `playwright test` (e.g. a spec file or --headed).
 */
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cargo, crateDir, PATH } from '../../server-rs/scripts/cargo.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const adminUrl = process.env.PARITY_ADMIN_DATABASE_URL || 'postgres://postgres@localhost:5432/postgres';
const dbName = `chef_e2e_${process.pid}`;
const dbUrl = (() => {
  const u = new URL(adminUrl);
  u.pathname = `/${dbName}`;
  return u.toString();
})();

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: false, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited with ${r.status}`);
};
const psql = (sql) => run('psql', [adminUrl, '-v', 'ON_ERROR_STOP=1', '-q', '-c', sql]);

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.listen(0, '127.0.0.1', () => {
    const { port } = srv.address();
    srv.close(() => resolve(port));
  });
  srv.on('error', reject);
});

async function waitForHealth(base, child) {
  for (let i = 0; i < 300; i++) {
    if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode})`);
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server did not become healthy');
}

let server;
let code = 1;
try {
  if (!process.env.E2E_SKIP_CLIENT_BUILD) {
    console.log('[e2e] building the client');
    run('npm', ['--prefix', path.join(root, 'client'), 'run', 'build'], { shell: process.platform === 'win32' });
  }
  console.log('[e2e] building server-rs');
  run(cargo, ['build', '--quiet'], { cwd: crateDir, env: { ...process.env, PATH, Path: PATH, SQLX_OFFLINE: 'true' } });

  console.log(`[e2e] creating database ${dbName}`);
  psql(`CREATE DATABASE ${dbName}`);

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  // cargo puts the binary under CARGO_TARGET_DIR when it is set (relative
  // paths are relative to the crate, where cargo runs).
  const targetDir = path.resolve(crateDir, process.env.CARGO_TARGET_DIR || 'target');
  const exe = path.join(targetDir, 'debug', process.platform === 'win32' ? 'chef-server.exe' : 'chef-server');
  server = spawn(exe, [], {
    // Run outside server-rs/ so its .env (dev settings) is never picked up.
    cwd: os.tmpdir(),
    stdio: ['ignore', 'inherit', 'inherit'],
    env: {
      ...process.env,
      DATABASE_URL: dbUrl,
      PORT: String(port),
      NODE_ENV: 'test',
      JWT_SECRET: 'test-jwt-secret-for-e2e-tests',
      INTAKE_SECRET: 'test-intake-secret-for-e2e-tests',
      CLIENT_URL: base,
      CLIENT_DIST: path.join(root, 'client', 'dist'),
      // Tests must never send real mail, take payments or call the AI API.
      EMAIL_PROVIDER: 'smtp',
      EMAIL_HOST: '',
      RESEND_API_KEY: '',
      EMAIL_CAPTURE: 'false',
      PAYMENTS_MODE: 'manual',
      SIGNUP_MODE: 'open',
      ANTHROPIC_API_KEY: '',
      AUTO_BACKUP: 'false',
      RUST_LOG: process.env.RUST_LOG || 'warn',
    },
  });
  await waitForHealth(base, server);
  console.log(`[e2e] server-rs up at ${base}`);

  const cli = path.join(here, 'node_modules', '@playwright', 'test', 'cli.js');
  const r = spawnSync(process.execPath, [cli, 'test', ...process.argv.slice(2)], {
    cwd: here,
    stdio: 'inherit',
    env: { ...process.env, E2E_BASE_URL: base },
  });
  code = r.status ?? 1;
} catch (err) {
  console.error(`[e2e] ${err.message}`);
} finally {
  if (server && server.exitCode === null) server.kill();
  if (!process.env.PARITY_KEEP_DB) {
    await new Promise((r) => setTimeout(r, 300));
    try { psql(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`); } catch (e) { console.error(`[e2e] ${e.message}`); }
  }
}
process.exit(code);
