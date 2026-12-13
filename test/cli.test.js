// Argument parsing is the surface every command goes through, and it had no tests:
// a boolean flag used to swallow the positional argument that followed it.
import '../test-support/isolate.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
const run = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: process.env });

test('report accepts a boolean flag before the trap id', () => {
  const r = run(['report', '--json', 'trap-f5d40a', '--outcome', 'miss']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /trap-f5d40a/);
});

test('an invalid outcome fails with a readable message', () => {
  const r = run(['report', 'trap-f5d40a', '--outcome', 'hti']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /hit\|wrong\|miss/);
});

test('approve refuses to write a trap without an exit', () => {
  const r = run(['approve', 'draft-nope', '--exit', '']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--exit/);
});

test('scan rejects a non-numeric --min', () => {
  const r = run(['scan', '--min', 'abc']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /positive integer/);
});

test('replay reports a missing transcript directory', () => {
  const r = run(['replay', '--dir', path.join('Z:', 'definitely-missing')]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /transcript directory not found/);
});
