// Isolate the user trap directory: the fixtures are matched against the bundled
// library, and a stray ~/.trapkit/traps copy must not change the expected winner.
import '../test-support/isolate.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bestMatch } from '../src/store.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'errors.json'), 'utf8'));

// These are verbatim errors taken from real transcripts, not cleaned-up samples:
// formatting, wrapper tags and surrounding noise are kept exactly as they appear.
fixtures.forEach((f, i) => {
  const head = f.error.split('\n')[0].slice(0, 60);
  test(`verbatim error ${i}: ${head}`, () => {
    const hit = bestMatch({ error: f.error });
    assert.equal(hit ? hit.trap.id : null, f.expect, `expect ${f.expect}`);
  });
});

test('an Edit error wrapped in tool_use_error still matches', () => {
  const hit = bestMatch({
    error: '<tool_use_error>String to replace not found in file.</tool_use_error>',
  });
  assert.equal(hit?.trap.id, 'trap-f5d40a');
});

// The traps below were seeded by hand and have no recorded error in the transcript
// history, so their behaviour is locked with constructed input and labelled
// [synthetic] to keep them distinguishable from the verbatim samples above.
test('[synthetic] TS2307 is scoped to the @acme/ui trap', () => {
  // The trap explains one specific monorepo package, so another missing module must
  // not inherit its exit (the old `symbol: TS2307` trigger matched every TS2307).
  assert.equal(
    bestMatch({
      error: "src/app.ts(3,20): error TS2307: Cannot find module 'lodash-es' or its corresponding type declarations.",
    }),
    null,
  );
  const hit = bestMatch({
    error: "src/app.ts(3,20): error TS2307: Cannot find module '@acme/ui' or its corresponding type declarations.",
  });
  assert.equal(hit?.trap.id, 'trap-ts-module-not-found');
});

test('[synthetic] HTML parsed as JSON', () => {
  const hit = bestMatch({ error: 'SyntaxError: Unexpected token \'<\', "<!DOCTYPE html>"... is not valid JSON' });
  assert.equal(hit?.trap.id, 'trap-json-html');
});

test('[synthetic] npm EPERM matches while another EPERM does not', () => {
  const err = 'npm ERR! code EPERM\nnpm ERR! syscall mkdir';
  assert.equal(bestMatch({ error: err, command: 'npm install' })?.trap.id, 'trap-windows-eperm');
  // Same errno, different origin: one trap must not swallow the other case.
  assert.equal(bestMatch({ error: "EPERM: operation not permitted, open '<path>'" }), null);
});

// P0-2: a command is not evidence on its own. These are the two false injections the
// review reproduced: a healthy install raising ask in PreToolUse, and an unrelated npm
// failure receiving the EPERM exit in PostToolUse.
test('[synthetic] a healthy npm install is not a match on its own', () => {
  assert.equal(bestMatch({ command: 'npm install' }), null);
});

test('[synthetic] an unrelated npm failure does not receive the EPERM exit', () => {
  assert.equal(bestMatch({ error: 'npm ERR! code ETARGET', command: 'npm install' }), null);
});

test('[synthetic] a real Claude Code EPERM payload matches without a command trigger', () => {
  // Verbatim shape of a failed Bash tool_result: the wrapper line comes first, the
  // identifying line second. The trap must still fire now that command_pattern is gone.
  const err = 'Exit code 1\nnpm ERR! code EPERM\nnpm ERR! syscall rename';
  assert.equal(bestMatch({ error: err })?.trap.id, 'trap-windows-eperm');
});

test('fixtures carry no local absolute paths or replacement characters', () => {
  for (const f of fixtures) {
    assert.ok(!/[A-Za-z]:\\/.test(f.error), `drive path leaked: ${f.error.slice(0, 40)}`);
    assert.ok(
      !/(?:^|[\s'"`(])\/(?:home|Users|root|tmp|var)\//.test(f.error),
      `posix path leaked: ${f.error.slice(0, 40)}`,
    );
    assert.ok(!f.error.includes('\uFFFD'), 'replacement char leaked');
  }
});
