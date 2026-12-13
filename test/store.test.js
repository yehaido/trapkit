import '../test-support/isolate.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { score, globToRegExp, report, loadTraps, trapIdFor, bestMatch } from '../src/store.js';
import { fingerprint } from '../src/fingerprint.js';
import { STATS_FILE } from '../src/paths.js';

const ERR = "TypeError: Cannot read properties of null (reading 'split')";
const fp = fingerprint(ERR).key;

test('an exact fingerprint scores well above the threshold', () => {
  const trap = { trigger: [{ type: 'error_fingerprint', value: fp }], confidence: 0.9 };
  const r = score(trap, { error: ERR });
  assert.ok(r.score > 0.8, `score=${r.score}`);
});

test('an unrelated error scores zero', () => {
  const trap = { trigger: [{ type: 'error_fingerprint', value: fp }], confidence: 0.9 };
  const r = score(trap, { error: 'MODULE_NOT_FOUND: cannot find package foo' });
  assert.equal(r.score, 0);
});

test('path_is_dir only matches when the caller confirms a directory', () => {
  const trap = { trigger: [{ type: 'path_is_dir', value: true }], confidence: 0.85 };
  assert.ok(score(trap, { file: '/tmp/whatever', isDir: true }).score > 0.7);
  assert.equal(score(trap, { file: '/tmp/whatever', isDir: false }).score, 0);
  assert.equal(score(trap, { file: '/tmp/whatever' }).score, 0);
});

test('command_pattern matches on the command', () => {
  const trap = { trigger: [{ type: 'command_pattern', value: '^\\s*npm\\b' }], confidence: 0.9 };
  assert.ok(score(trap, { command: 'npm install' }).score > 0.5);
  assert.equal(score(trap, { command: 'git status' }).score, 0);
});

test('a weak command trigger alone cannot carry a fingerprint trap', () => {
  const trap = {
    trigger: [
      { type: 'error_fingerprint', value: 'EPERM|npm ERR! code EPERM' },
      { type: 'command_pattern', value: '^\\s*npm\\s+(i|install|ci)\\b' },
    ],
    confidence: 0.85,
  };
  const r = score(trap, { command: 'npm install' });
  assert.equal(r.score, 0, 'command alone must not pass the threshold for a fingerprint trap');
  assert.deepEqual(r.reasons, ['command'], 'the evidence is still reported for debugging');
});

test('a weak path_glob trigger alone cannot carry a fingerprint trap', () => {
  const trap = {
    trigger: [
      { type: 'error_fingerprint', value: 'UnicodeEncodeError|boom' },
      { type: 'path_glob', value: '**/*.py' },
    ],
    confidence: 0.9,
  };
  assert.equal(score(trap, { file: 'src/a.py' }).score, 0);
});

test('path_is_dir stays a strong fact even next to a fingerprint', () => {
  const trap = {
    trigger: [
      { type: 'error_fingerprint', value: "EISDIR|EISDIR: illegal operation on a directory, read '<path>'" },
      { type: 'path_is_dir', value: true },
    ],
    confidence: 0.85,
  };
  // stat() is decidable before the call, so this is the documented exception.
  assert.ok(score(trap, { file: '/tmp/dir', isDir: true }).score > 0.5);
  assert.equal(score(trap, { file: '/tmp/file', isDir: false, error: 'unrelated' }).score, 0);
});

test('the symbol trigger matches on error text alone', () => {
  const trap = {
    trigger: [{ type: 'symbol', value: 'String to replace not found in file' }],
    confidence: 0.9,
  };
  const r = score(trap, { error: '<tool_use_error>String to replace not found in file.</tool_use_error>' });
  assert.ok(r.score > 0.5, `score=${r.score}`);
});

test('an invalid regex does not throw', () => {
  const trap = { trigger: [{ type: 'command_pattern', value: '([' }] };
  assert.equal(score(trap, { command: 'npm test' }).score, 0);
});

test('glob supports ** and Windows backslashes', () => {
  const re = globToRegExp('**/*.py');
  assert.ok(re.test('D:\\work\\a\\b.py'.replace(/\\/g, '/')), 'a backslash path is normalised before matching');
  assert.ok(!re.test('D:/work/a/b.ts'));
  // score() must normalise the same way, and a glob written with backslashes must work.
  const trap = { trigger: [{ type: 'path_glob', value: '**\\*.py' }], confidence: 0.9 };
  assert.ok(score(trap, { file: 'D:\\work\\a\\b.py' }).score > 0);
});

test('report rejects an unknown outcome instead of silently writing the trap back', () => {
  assert.throws(() => report('trap-f5d40a', 'hti'), /invalid outcome/);
});

test('a miss is counted without moving hits or confidence', () => {
  const before = loadTraps().find((t) => t.id === 'trap-f5d40a');
  const after = report('trap-f5d40a', 'miss');
  assert.equal(after.hits, before.hits);
  assert.equal(after.confidence, before.confidence);
  assert.ok(after.misses >= 1, `misses=${after.misses}`);
  const stats = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
  assert.equal(stats['trap-f5d40a'].misses, after.misses);
});

test('trapIdFor derives one stable id from the primary fingerprint', () => {
  const a = trapIdFor([
    { type: 'error_fingerprint', value: 'x|y' },
    { type: 'symbol', value: 'z' },
  ]);
  const b = trapIdFor([{ type: 'error_fingerprint', value: 'x|y' }]);
  assert.equal(a, b, 'extra triggers must not change the id of the same dead end');
  assert.match(a, /^trap-[0-9a-f]{8}$/);
});

test('bestMatch accepts a preloaded trap list', () => {
  const traps = loadTraps();
  const hit = bestMatch({ error: "EISDIR: illegal operation on a directory, read 'x'" }, { traps });
  assert.equal(hit?.trap.id, 'trap-1a16da');
});
