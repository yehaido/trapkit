import test from 'node:test';
import assert from 'node:assert/strict';
import { preEmptible } from '../src/preempt.js';

const eisdir = "EISDIR: illegal operation on a directory, read 'x'";

test('reading a directory is decidable before acting', () => {
  const trap = { trigger: [{ type: 'error_fingerprint', value: 'x' }, { type: 'path_is_dir', value: true }] };
  assert.equal(preEmptible(trap, [], 0, eisdir), true);
});

test('an earlier call that satisfies the condition makes the first attempt preventable', () => {
  const trap = { trigger: [{ type: 'command_pattern', value: '^\\s*npm\\b' }] };
  const steps = [{ input: { command: 'npm install' } }, { input: { command: 'npm install' } }];
  assert.equal(preEmptible(trap, steps, 1, 'EPERM'), true);
});

test('error-text-only triggers cannot be pre-empted', () => {
  const trap = { trigger: [{ type: 'error_fingerprint', value: 'x' }] };
  const steps = [{ input: { command: 'npm install' } }];
  assert.equal(preEmptible(trap, steps, 1, 'EPERM'), false);
});

test('an earlier call that does not satisfy the condition is not pre-emption', () => {
  const trap = { trigger: [{ type: 'command_pattern', value: '^\\s*npm\\b' }] };
  const steps = [{ input: { command: 'git status' } }];
  assert.equal(preEmptible(trap, steps, 1, 'EPERM'), false);
});

test('a path condition is evaluated the same way', () => {
  const trap = { trigger: [{ type: 'path_glob', value: '**/*.py' }] };
  const steps = [{ input: { file_path: 'D:\\repo\\a.py' } }];
  assert.equal(preEmptible(trap, steps, 1, 'UnicodeEncodeError'), true);
});
