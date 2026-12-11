import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
const root = path.resolve(import.meta.dirname, '..');
for (const name of ['README.md', 'README.en.md', 'README.zh-CN.md', 'THIRD_PARTY_LICENSES.md', 'PRIVACY.md', 'CONTRIBUTING.md', 'docs/RELEASING.md']) {
	const text = readFileSync(path.join(root, name), 'utf8');
 	let fence = '', width = 0;
	const outside = text.split('\n').filter((line) => {
		const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (marker) {
			if (!fence) { fence = marker[1][0]; width = marker[1].length; return false; }
			if (marker[1][0] === fence && marker[1].length >= width && !marker[2].trim()) { fence = ''; return false; }
		}
		return !fence;
	}).join('\n');
	// Code spans use matching run lengths, so `` `nested` `` is one span.
	const prose = outside.replace(/(`+)([\s\S]*?)\1(?!`)/g, '');
	for (const [, target] of prose.matchAll(/\]\(([^)]+)\)/g)) {
		if (/^(?:https?:|#)/.test(target)) continue;
		assert.ok(existsSync(path.resolve(root, path.dirname(name), target.split('#')[0])), `${name}: missing ${target}`);
	}
}
const en = readFileSync(path.join(root, 'README.md'), 'utf8');
assert.ok(en.includes('plaintext') && en.includes('read-only') && en.includes('telemetry'));
console.log('PASS documentation links and privacy disclosures');

for (const [name, phrases] of [
 ['README.zh-CN.md', ['8 MiB', '不是峰值内存保证', '8 MiB，单条记录上限 16 MiB', '源定位字段保留原值', '指向 Vault 外', 'npm 10 和 npm 11', 'dist/parse-worker.js']],
 ['README.md', ['8 MiB', 'not a peak-memory guarantee', '8 MiB page cache', '16 MiB record limit', 'remain unredacted', 'leading outside the vault', 'npm 10 and npm 11', 'dist/parse-worker.js']],
]) {
 const text = readFileSync(path.join(root, name), 'utf8');
 for (const phrase of phrases) assert.ok(text.includes(phrase), `${name}: missing disclosure ${phrase}`);
}
console.log('PASS memory, source locator, symlink boundary and build disclosures');

assert.ok(en.includes('[中文说明](README.zh-CN.md)'));
assert.ok(readFileSync(path.join(root, 'README.zh-CN.md'), 'utf8').includes('[English documentation](README.md)'));
console.log('PASS both language guides remain reachable from the release README');

assert.ok(en.includes('maintainer reports Windows testing'));
assert.ok(en.includes('1.7.7 and 1.15.1'));
assert.ok(en.includes('Linux and Intel Mac have not'));
console.log('PASS platform coverage distinguishes host results, user reports and untested systems');
