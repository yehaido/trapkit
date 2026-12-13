// P0-3: every user-created file (traps, drafts, rejected fingerprints, statistics and
// the event log) must live under TRAPKIT_HOME / ~/.trapkit, never inside the package
// checkout. test-support/isolate.js is imported first so DATA_ROOT points at a temp dir.
import '../test-support/isolate.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DATA_DRAFTS, DATA_REJECTED, DATA_ROOT, DATA_TRAPS, EVENTS_FILE, STATS_FILE, writeText } from '../src/paths.js';
import { loadTraps, report, writeTrap, trapIdFor } from '../src/store.js';
import { approveDraft, rejectDraft, rejectedFingerprints } from '../src/draft.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_TRAPS = path.resolve(HERE, '..', 'traps');
const HOOK = path.resolve(HERE, '..', 'src', 'hook.js');

test('writeTrap defaults to the data root, not the package traps directory', () => {
  const trap = {
    id: 'trap-paths-test',
    kind: 'runtime',
    trigger: [{ type: 'error_fingerprint', value: 'generic|trapkit paths test' }],
    symptom: 'test only',
    wrong_paths: [],
    correct_exit: 'stay in the data root',
    confidence: 0.85,
  };
  const file = writeTrap(trap);
  assert.equal(file, path.join(DATA_TRAPS, 'trap-paths-test.json'));
  assert.ok(file.startsWith(DATA_ROOT + path.sep));
  assert.ok(fs.existsSync(file));
  assert.equal(fs.existsSync(path.join(PACKAGE_TRAPS, 'trap-paths-test.json')), false);
});

test('report writes stats.json and leaves the packaged trap untouched', () => {
  const before = loadTraps().find((t) => t.id === 'trap-windows-eperm');
  assert.ok(before, 'the bundled EPERM trap must be loaded');
  assert.ok(before._file.startsWith(PACKAGE_TRAPS + path.sep), 'the fixture must live in the package');

  const content = fs.readFileSync(before._file, 'utf8');
  const mtime = fs.statSync(before._file).mtimeMs;

  const updated = report('trap-windows-eperm', 'hit');
  assert.equal(updated.hits, (before.hits || 0) + 1);
  assert.equal(fs.readFileSync(before._file, 'utf8'), content, 'report must not rewrite a package trap');
  assert.equal(fs.statSync(before._file).mtimeMs, mtime);

  const stats = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
  assert.equal(stats['trap-windows-eperm'].hits, updated.hits);

  const merged = loadTraps().find((t) => t.id === 'trap-windows-eperm');
  assert.equal(merged.hits, updated.hits, 'loadTraps must merge the stats copy back by id');
});

test('drafts, approvals and rejections stay under the data root', () => {
  const draft = {
    id: 'draft-paths-approve',
    status: 'draft',
    kind: 'runtime',
    trigger: [{ type: 'error_fingerprint', value: 'generic|draft paths test' }],
    symptom: 'test only',
    wrong_paths: [],
    correct_exit: '',
    occurrences: 1,
    evidence: { transcript: null },
  };
  fs.mkdirSync(DATA_DRAFTS, { recursive: true });
  fs.writeFileSync(path.join(DATA_DRAFTS, 'draft-paths-approve.json'), JSON.stringify(draft));

  const approved = approveDraft('draft-paths-approve', 'do the thing that works');
  // The file name is the trap id (same scheme as promote / trap_new), not the draft id.
  const expected = path.join(DATA_TRAPS, `${trapIdFor(draft.trigger)}.json`);
  assert.equal(approved, expected);
  assert.ok(fs.existsSync(approved));
  assert.equal(fs.existsSync(path.join(PACKAGE_TRAPS, path.basename(expected))), false);

  const other = { ...draft, id: 'draft-paths-reject', trigger: [{ type: 'error_fingerprint', value: 'generic|reject paths test' }] };
  fs.writeFileSync(path.join(DATA_DRAFTS, 'draft-paths-reject.json'), JSON.stringify(other));
  const rejected = rejectDraft('draft-paths-reject', 'not a dead end');
  assert.equal(rejected.id, 'draft-paths-reject');
  assert.ok(fs.existsSync(path.join(DATA_REJECTED, 'draft-paths-reject.json')));
  assert.ok(rejectedFingerprints().has('generic|reject paths test'), 'rejected fingerprints must be read from the data root');
});

test('the hook event log lives under TRAPKIT_HOME and rotates past 5 MB', () => {
  fs.mkdirSync(DATA_ROOT, { recursive: true });
  const oversized = 'x'.repeat(5 * 1024 * 1024 + 128);
  fs.writeFileSync(EVENTS_FILE, oversized);

  const payload = JSON.stringify({
    tool_name: 'Bash',
    tool_input: { command: 'true' },
    tool_response: { is_error: true, content: 'Exit code 1' },
  });
  const run = spawnSync(process.execPath, [HOOK, '--event', 'post'], { input: payload, encoding: 'utf8' });

  assert.equal(run.status, 0, `hook must exit 0, got ${run.status}`);
  assert.equal(fs.readFileSync(`${EVENTS_FILE}.1`, 'utf8').length, oversized.length);
  assert.ok(fs.statSync(EVENTS_FILE).size < 4096, 'a fresh log must be started after rotation');
  const record = JSON.parse(fs.readFileSync(EVENTS_FILE, 'utf8').trim());
  assert.equal(record.event, 'post');
  assert.equal(record.tool, 'Bash');
});

test('writeText creates parents and leaves no temp file behind', () => {
  const file = path.join(DATA_ROOT, 'nested', 'state.json');
  writeText(file, '{"a":1}');
  writeText(file, '{"a":2}');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).a, 2);
  const leftovers = fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});
