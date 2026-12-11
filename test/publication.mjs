import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const manifest = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'));
assert.equal(pkg.name, 'obsidian-prompthub');
assert.equal(pkg.license, 'MIT');
assert.equal(pkg.author, 'Neo');
assert.equal(manifest.author, 'Neo');
assert.equal(pkg.scripts.test, 'npm run test:unit');
assert.ok(pkg.scripts['test:real'].startsWith('node scripts/require-local-data-consent.mjs && '));
assert.ok((await readFile(path.join(root, 'LICENSE'), 'utf8')).includes('Copyright (c) 2026 Neo'));

const skipped = new Set(['.git', 'node_modules', 'dist', 'release']);
const forbidden = /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.DS_Store|HANDOFF\.md|AGENTS\.md|index\.json(?:\..*)?|data\.json)$|\.(?:jsonl(?:\.zst)?|db(?:-wal|-shm)?|sqlite(?:-wal|-shm)?|pem|key|log|map)$/i;
const allowedUsers = new Set(['example', 'demo', 'sample', 'tester', 'fixture', 'me']);
let count = 0;
async function checkTree(dir, relative = '') {
 for (const entry of await readdir(dir, { withFileTypes: true })) {
  if (skipped.has(entry.name)) continue;
  const name = relative ? `${relative}/${entry.name}` : entry.name;
  assert.ok(!entry.isSymbolicLink(), `Unexpected symlink: ${name}`);
  assert.ok(!forbidden.test(name), `Private or local artifact: ${name}`);
  const full = path.join(dir, entry.name);
  if (entry.isDirectory()) { await checkTree(full, name); continue; }
  const text = await readFile(full, 'utf8');
  for (const match of text.matchAll(/\/(?:Users|home)\/([A-Za-z0-9_.-]+)/g)) {
   assert.ok(allowedUsers.has(match[1]), `Non-fixture home path in ${name}`);
  }
  assert.ok(!/(?:gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16})/.test(text), `Credential-shaped literal in ${name}`);
  assert.ok(!/https?:\/\/[^\s/]+:[^\s/@]+@/.test(text), `Credentials in URL: ${name}`);
  count++;
 }
}
await checkTree(root);
// Release bundles must carry project notices even when only three install files are used.
for (const name of ['main.js', 'dist/parse-worker.js']) {
 try {
  await stat(path.join(root, name));
  const bundle = await readFile(path.join(root, name), 'utf8');
  assert.ok(bundle.includes('Copyright (c) 2026 Neo'), `Missing project notice: ${name}`);
  assert.ok(bundle.includes('Copyright (c) 2020 Arjun Barrett'), `Missing dependency notice: ${name}`);
  assert.ok(!/sourceMappingURL=/.test(bundle), `Unexpected source map in release: ${name}`);
 } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
console.log(`PASS public source policy, identity, licenses and fixture-only defaults (${count} files)`);
