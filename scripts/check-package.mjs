// Smoke-test the actual tarball, not package self-references resolved from the checkout.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from './serve.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'hostless consumer '));
const npm = (cwd, ...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd, stdio: 'inherit' });
try {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  npm(root, 'pack', '--silent', '--pack-destination', dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  npm(dir, 'install', '--no-fund', '--no-audit', '--ignore-scripts', '--prefer-offline', `./hostless-${pkg.version}.tgz`);
  const installed = join(dir, 'node_modules', 'hostless');
  const files = Object.values(pkg.exports).flatMap((entry) => typeof entry === 'string' ? [entry] : Object.values(entry));
  for (const file of [...files, 'CONTRIBUTING.md', 'docs/endpoints.json']) assert.ok(existsSync(join(installed, file)), file);
  const source = `import { savedRole, Room, createReplica } from 'hostless';
import { ManualClock } from 'hostless/testing';
import { defineHostlessElements } from 'hostless/ui';
import { joinRoom } from 'hostless/browser';
for (const api of [savedRole, Room.prototype.sendConfirmed, createReplica, ManualClock, defineHostlessElements, joinRoom]) {
  if (typeof api !== 'function') throw Error('missing export');
}`;
  execFileSync(process.execPath, ['--input-type=module', '-e', source], { cwd: dir, stdio: 'inherit' });
  writeFileSync(join(dir, 'consumer.ts'), source);
  execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict',
    '--module', 'NodeNext', '--target', 'ES2023', '--skipLibCheck', 'consumer.ts'], { cwd: dir, stdio: 'inherit' });
  const server = await serve(installed, 0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await fetch(`${base}/%broken`)).status, 400);
    assert.equal((await fetch(`${base}/%2e%2e%2fhostless-other/`)).status, 403);
    assert.equal((await (await fetch(`${base}/package.json`)).json()).version, pkg.version);
  } finally {
    server.close();
  }
  console.log(`Installed and verified hostless@${pkg.version}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
