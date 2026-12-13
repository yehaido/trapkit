// The MCP server is a second writer of traps; it must use the same id scheme as the CLI
// and must not replace a curated trap without an explicit overwrite.
import '../test-support/isolate.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { trapIdFor } from '../src/store.js';
import { fingerprint } from '../src/fingerprint.js';

const MCP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'mcp.js');

function rpc(messages) {
  const r = spawnSync(process.execPath, [MCP], {
    input: `${messages.map((m) => JSON.stringify(m)).join('\n')}\n`,
    encoding: 'utf8',
    env: process.env,
  });
  assert.equal(r.status, 0);
  return r.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } };
const call = (id, args) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name: 'trap_new', arguments: args },
});

test('trap_new refuses to overwrite unless overwrite: true', () => {
  const args = { symptom: 's', correct_exit: 'e', error_sample: 'SomeError: boom 42' };
  const out = rpc([
    init,
    call(2, args),
    call(3, { ...args, symptom: 'second' }),
    call(4, { ...args, symptom: 'third', overwrite: true }),
  ]);
  assert.equal(out[1].result.isError, undefined);
  assert.equal(out[2].result.isError, true);
  assert.match(out[2].result.content[0].text, /overwrite/);
  assert.equal(out[3].result.isError, undefined);
});

test('trap_new uses the shared 8-hex id scheme', () => {
  const errorSample = 'OtherError: boom 7';
  const out = rpc([init, call(2, { symptom: 's', correct_exit: 'e', error_sample: errorSample })]);
  const expected = trapIdFor([
    { type: 'error_fingerprint', value: fingerprint(errorSample).key },
  ]);
  assert.match(out[1].result.content[0].text, new RegExp(expected));
});
