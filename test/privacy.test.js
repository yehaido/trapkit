// Drafts are local, but approving one turns it into a trap that can be shared. These
// tests lock the redaction that has to happen before that point.
import '../test-support/isolate.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactPaths } from '../src/fingerprint.js';
import { draftFromCandidates, approveDraft, listDrafts } from '../src/draft.js';
import { scanFile, mineCandidates } from '../src/scan.js';
import { DATA_DRAFTS } from '../src/paths.js';

const candidate = (over = {}) => ({
  id: 'cand-abc123',
  fingerprint: "ENOENT|ENOENT: no such file or directory, open '<path>'",
  error_sample: "ENOENT: no such file or directory, open 'C:\\Users\\alice\\proj\\a.ts'",
  occurrences: 3,
  confidence: 0.8,
  files: ['C:\\Users\\alice\\proj\\a.ts'],
  attempts: [
    { tool: 'Bash', command: 'npm install --token SECRET123', preview: 'cmd' },
    { tool: 'Bash', command: 'npm install --token SECRET123', preview: 'cmd' },
  ],
  evidence: { session: 'sess-local', lines: [10, 20] },
  fix: null,
  ...over,
});

test('redactPaths masks drive-letter and POSIX paths', () => {
  assert.ok(!/[A-Za-z]:\\/.test(redactPaths("open 'C:\\Users\\alice\\proj\\a.ts'")));
  assert.ok(redactPaths("open '/home/alice/proj/a.ts'").includes('<path>'));
});

test('a draft symptom is path-redacted before it is written', () => {
  const [d] = draftFromCandidates([candidate()], { limit: 1 });
  assert.ok(!/[A-Za-z]:\\/.test(d.symptom), d.symptom);
  assert.ok(d.symptom.includes('<path>'), d.symptom);
});

test('a draft never records command text or its arguments', () => {
  const [d] = draftFromCandidates([candidate({ id: 'cand-def456' })], { limit: 1 });
  assert.ok(!JSON.stringify(d).includes('SECRET123'));
  assert.ok(!JSON.stringify(d).includes('npm install'));
});

test('approving a draft drops the local transcript reference', () => {
  const id = 'draft-clear1';
  const draft = {
    id,
    status: 'draft',
    kind: 'runtime',
    trigger: [{ type: 'error_fingerprint', value: 'x|y' }],
    symptom: 's',
    wrong_paths: [],
    correct_exit: '',
    evidence: { commit: null, transcript: 'sess-local#L10-L20' },
    confidence: 0.6,
  };
  fs.mkdirSync(DATA_DRAFTS, { recursive: true });
  fs.writeFileSync(path.join(DATA_DRAFTS, `${id}.json`), JSON.stringify(draft));

  const dest = approveDraft(id, 'do the thing that works');
  const saved = JSON.parse(fs.readFileSync(dest, 'utf8'));
  assert.equal(saved.evidence.transcript, null);
  assert.equal(saved.evidence.commit, null);
});

test('candidates keep only the first token of a command', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trapkit-scan-'));
  const file = path.join(dir, 'session.jsonl');
  const body = 'Exit code 1\nnpm ERR! code EPERM\nnpm ERR! syscall rename';
  const pair = (id) => [
    JSON.stringify({
      message: {
        content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'npm install --token SECRET123' } }],
      },
    }),
    JSON.stringify({
      message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: body }] },
    }),
  ];
  fs.writeFileSync(file, [...pair('t1'), ...pair('t2')].join('\n'));

  const candidates = mineCandidates([await scanFile(file)], { minOccurrences: 2 });
  assert.equal(candidates.length, 1, 'two identical failures must mine one candidate');
  assert.equal(candidates[0].attempts[0].command, 'npm');
  assert.ok(!JSON.stringify(candidates[0]).includes('SECRET123'));
});

test('a corrupt draft is reported, and skipped by listDrafts', () => {
  fs.mkdirSync(DATA_DRAFTS, { recursive: true });
  fs.writeFileSync(path.join(DATA_DRAFTS, 'draft-bad1.json'), '{ oops');
  assert.throws(() => approveDraft('draft-bad1', 'x'), /not valid JSON|Unexpected token/);
  assert.ok(!listDrafts().some((d) => d.id === 'draft-bad1'));
});
