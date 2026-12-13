// P0-1: install/uninstall must only ever claim and remove this package's own hook.
// The environment is isolated by test-support/isolate.js (imported first) and re-pointed at
// a fresh directory per test, so neither the runner's real ~/.claude nor a previous
// test's settings.json can leak in.
import '../test-support/isolate.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installHooks, uninstallHooks } from '../src/install.js';

// A hook that belongs to another tool, but uses the same generic `src/hook.js` file
// name that the old substring check treated as trapkit's.
const FOREIGN = {
  matcher: 'Edit',
  hooks: [{ type: 'command', command: 'node C:\\other-tool\\src\\hook.js' }],
};

function freshSettings(initial) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'trapkit-install-'));
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  const file = path.join(home, '.claude', 'settings.json');
  if (initial) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(initial, null, 2)}\n`);
  }
  return file;
}

function read(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('uninstall removes our entries but keeps a foreign src/hook.js hook', () => {
  const file = freshSettings();
  const installed = installHooks();
  assert.equal(installed.added.length, 2);
  assert.deepEqual(Object.keys(read(file).hooks).sort(), ['PostToolUse', 'PreToolUse']);

  // Another tool installed its own hook pointing at a different src/hook.js.
  const settings = read(file);
  settings.hooks.PostToolUse.push(FOREIGN);
  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);

  const result = uninstallHooks();
  assert.equal(result.removed, 2, 'both trapkit entries must be counted');
  const after = read(file);
  assert.deepEqual(after.hooks.PostToolUse, [FOREIGN], 'the foreign hook must survive');
  assert.equal(after.hooks.PreToolUse, undefined, 'trapkit-only event must be dropped');
  assert.ok(after.hooks, 'the hooks object itself must survive');
});

test('a second install keeps the first backup and does not duplicate entries', () => {
  const original = { theme: 'dark' };
  const file = freshSettings(original);
  const first = installHooks();
  const backup = `${file}.bak-trapkit`;
  assert.equal(first.backup, backup);
  assert.deepEqual(read(backup), original);

  installHooks();
  assert.deepEqual(read(backup), original, 'the second install must not overwrite the original backup');
  assert.equal(read(file).hooks.PostToolUse.length, 1, 'install must stay idempotent');
  assert.equal(read(file).hooks.PreToolUse.length, 1);
});

test('uninstall with nothing of ours leaves settings.json untouched', () => {
  const file = freshSettings({ hooks: { PostToolUse: [FOREIGN] } });
  const before = fs.readFileSync(file, 'utf8');
  const mtime = fs.statSync(file).mtimeMs;

  const result = uninstallHooks();
  assert.equal(result.removed, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'removed === 0 must not rewrite the file');
  assert.equal(fs.statSync(file).mtimeMs, mtime);
});

test('install keeps a foreign hook that was already there', () => {
  const file = freshSettings({ hooks: { PostToolUse: [FOREIGN] } });
  installHooks();
  const after = read(file);
  assert.equal(after.hooks.PostToolUse.length, 2, 'ours is appended, the foreign entry stays');
  assert.deepEqual(after.hooks.PostToolUse[0], FOREIGN);
});

test('install --dry-run does not create settings.json', () => {
  const file = freshSettings();
  const result = installHooks({ dryRun: true });
  assert.equal(result.dryRun, true);
  assert.ok(result.preview.includes('PostToolUse'));
  assert.equal(fs.existsSync(file), false);
});

test('installed hooks carry a timeout', () => {
  const file = freshSettings();
  installHooks();
  const settings = read(file);
  assert.equal(settings.hooks.PostToolUse[0].hooks[0].timeout, 10);
  assert.equal(settings.hooks.PreToolUse[0].hooks[0].timeout, 10);
});

test('uninstall keeps a foreign hook that shares an entry with ours', () => {
  const file = freshSettings();
  installHooks();
  const settings = read(file);
  const merged = {
    matcher: 'Edit',
    hooks: [
      ...settings.hooks.PostToolUse[0].hooks,
      { type: 'command', command: 'node C:\\other-tool\\src\\hook.js' },
    ],
  };
  settings.hooks.PostToolUse = [merged];
  fs.writeFileSync(file, JSON.stringify(settings));

  const result = uninstallHooks();
  assert.equal(result.removed, 2, 'one post hook plus one pre hook');
  const after = read(file);
  assert.equal(after.hooks.PostToolUse.length, 1, 'the entry survives because a foreign hook is left');
  assert.equal(after.hooks.PostToolUse[0].hooks.length, 1);
  assert.match(after.hooks.PostToolUse[0].hooks[0].command, /other-tool/);
});

test('a corrupt settings.json fails with an actionable message', () => {
  const file = freshSettings();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ not json');
  assert.throws(() => installHooks(), /not valid JSON/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ not json', 'the broken file must be left alone');
});
