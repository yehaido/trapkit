// End-to-end checks for the injection path: the hook must stay silent unless a trap
// matches, and must always exit 0 with complete JSON (the agent's session depends on it).
import '../test-support/isolate.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(here, '..', 'src', 'hook.js');

function runHook(event, payload) {
  return spawnSync(process.execPath, [HOOK, '--event', event], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    env: process.env,
  });
}

test('post hook injects the trap for a real failed Bash payload', () => {
  const r = runHook('post', {
    tool_name: 'Bash',
    tool_input: { command: 'npm install' },
    tool_response: {
      is_error: true,
      content: 'Exit code 1\nnpm ERR! code EPERM\nnpm ERR! syscall rename',
    },
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /"decision":"block"/);
  assert.match(r.stdout, /trap-windows-eperm/);
});

test('post hook stays silent and exits 0 on a healthy call', () => {
  const r = runHook('post', {
    tool_name: 'Read',
    tool_input: { file_path: 'README.md' },
    tool_response: { content: '# title' },
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), '');
});

test('hook exits 0 on invalid JSON', () => {
  const r = runHook('post', 'not-json');
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), '');
});

test('pre hook asks before touching a directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trapkit-dir-'));
  const r = runHook('pre', {
    tool_name: 'Read',
    tool_input: { file_path: dir },
    tool_response: { is_error: false, content: '' },
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /"permissionDecision":"ask"/);
});
