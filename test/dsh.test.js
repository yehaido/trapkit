// DSH evidence adapter: the pod-lite plugin stores one JSON line per captured event, with
// only bounded previews. Mining has to pair calls with results and survive truncation.
import '../test-support/isolate.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanPodEvents } from '../src/dsh.js';
import { mineCandidates } from '../src/scan.js';

const event = (over) => ({ v: 1, ts: 1, sessionId: 'sess-1', seq: 0, ...over });

function writeEvents(records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trapkit-pod-'));
  const file = path.join(dir, 'events.jsonl');
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n'));
  return file;
}

const call = (callId, args) =>
  event({ kind: 'tool_call', tool: 'Bash', callId, argsPreview: JSON.stringify(args) });
const result = (callId, output, isError = true) =>
  event({ kind: 'tool_result', tool: 'Bash', callId, isError, outputPreview: output });

test('pairs tool calls with results by callId', () => {
  const file = writeEvents([
    call('c1', { command: 'npm install' }),
    result('c1', 'Exit code 1\nnpm ERR! code EPERM'),
    call('c2', { file_path: 'src/a.js' }),
    result('c2', 'ok', false),
  ]);
  const [session] = scanPodEvents(file);
  assert.equal(session.steps.length, 2);
  assert.equal(session.steps[0].input.command, 'npm install');
  assert.equal(session.steps[0].isError, true);
  assert.equal(session.steps[0].tool, 'Bash');
  assert.equal(session.steps[1].isError, false);
});

test('two identical DSH failures mine one candidate', () => {
  const error = 'Exit code 1\nnpm ERR! code EPERM\nnpm ERR! syscall rename';
  const file = writeEvents([
    call('c1', { command: 'npm install --token SECRET123' }),
    result('c1', error),
    call('c2', { command: 'npm install --token SECRET123' }),
    result('c2', error),
  ]);
  const candidates = mineCandidates(scanPodEvents(file), { minOccurrences: 2 });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].occurrences, 2);
  assert.equal(candidates[0].attempts[0].command, 'npm');
  assert.ok(!JSON.stringify(candidates[0]).includes('SECRET123'));
});

test('a truncated argsPreview does not lose the candidate', () => {
  const error = 'Exit code 1\nnpm ERR! code EPERM';
  const file = writeEvents([
    event({ kind: 'tool_call', tool: 'Bash', callId: 'c1', argsPreview: '{"command": "npm inst' }),
    result('c1', error),
    event({ kind: 'tool_call', tool: 'Bash', callId: 'c2', argsPreview: '{"command": "npm inst' }),
    result('c2', error),
  ]);
  const candidates = mineCandidates(scanPodEvents(file), { minOccurrences: 2 });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].attempts[0].command, null);
});
