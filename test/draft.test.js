import test from 'node:test';
import assert from 'node:assert/strict';
import { inferTriggers } from '../src/draft.js';

test('an identical command prefix is inferred as a narrow command pattern', () => {
  const t = inferTriggers({
    fingerprint: 'f',
    error_sample: 'boom',
    files: [],
    attempts: [
      { tool: 'Bash', command: 'python run.py' },
      { tool: 'Bash', command: 'python main.py' },
    ],
  });
  const cmd = t.find((x) => x.type === 'command_pattern');
  assert.equal(cmd.value, '^\\s*python\\b');
});

test('no command pattern is inferred when the commands disagree', () => {
  const t = inferTriggers({
    fingerprint: 'f',
    error_sample: 'boom',
    files: [],
    attempts: [
      { tool: 'Bash', command: 'npm i' },
      { tool: 'Bash', command: 'pip install x' },
    ],
  });
  assert.equal(t.some((x) => x.type === 'command_pattern'), false);
});

test('no path condition when the file extensions are mixed', () => {
  const t = inferTriggers({
    fingerprint: 'f',
    error_sample: 'boom',
    files: ['a.js', 'b.py'],
    attempts: [],
  });
  assert.equal(t.some((x) => x.type === 'path_glob'), false);
});

test('EISDIR becomes a stat-able directory condition', () => {
  const t = inferTriggers({
    fingerprint: 'f',
    error_sample: "EISDIR: illegal operation on a directory, read 'x'",
    files: [],
    attempts: [],
  });
  assert.equal(t.some((x) => x.type === 'path_is_dir'), true);
});
