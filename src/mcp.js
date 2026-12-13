#!/usr/bin/env node
// Zero-dependency MCP stdio server speaking newline-delimited JSON-RPC 2.0.
// Four tools are exposed; trap_check returns at most one match.
import fs from 'node:fs';
import path from 'node:path';
import { bestMatch, loadTraps, report, writeTrap, trapIdFor } from './store.js';
import { fingerprint, isLowSignal, shortKey } from './fingerprint.js';
import { formatHit } from './format.js';
import { DATA_TRAPS } from './paths.js';

const SERVER = { name: 'trapkit', version: '0.1.0' };

const TOOLS = [
  {
    name: 'trap_check',
    description:
      'Check the trap library before acting. Pass the error text, file path, symbol or command; at most one trap is returned with its wrong paths and the exit that works. An empty result means nothing matched — do not retry.',
    inputSchema: {
      type: 'object',
      properties: {
        error: { type: 'string', description: 'Error text returned by the tool (first few lines, verbatim)' },
        file: { type: 'string', description: 'Path being edited or read' },
        symbol: { type: 'string', description: 'Function, class or command involved' },
        command: { type: 'string', description: 'Shell command about to run' },
      },
    },
  },
  {
    name: 'trap_report',
    description:
      'Report the outcome of the last trap: hit = the dead end was actually avoided, wrong = the match was a false positive, miss = it did not fire. Adjusts confidence.',
    inputSchema: {
      type: 'object',
      properties: {
        trap_id: { type: 'string' },
        outcome: { type: 'string', enum: ['hit', 'wrong', 'miss'] },
      },
      required: ['trap_id', 'outcome'],
    },
  },
  {
    name: 'trap_new',
    description:
      'Write a trap by hand. correct_exit is required: recording only what not to do sends the agent down another wrong path.',
    inputSchema: {
      type: 'object',
      properties: {
        symptom: { type: 'string', description: 'Symptom, one line' },
        correct_exit: { type: 'string', description: 'The exit that works (required)' },
        wrong_paths: { type: 'array', items: { type: 'string' }, description: 'Known wrong paths, each with why it fails' },
        error_sample: { type: 'string', description: 'One real error message, used to build the fingerprint' },
        symbol: { type: 'string' },
        path_glob: { type: 'string' },
        kind: { type: 'string', enum: ['runtime', 'api', 'tooling', 'data', 'env'] },
        ecosystem: { type: 'string', description: 'e.g. typescript@5; the trap will not match on another version' },
        scope: { type: 'string', enum: ['repo', 'org', 'public'] },
        overwrite: { type: 'boolean', description: 'Replace an existing trap that has the same id (default false)' },
      },
      required: ['symptom', 'correct_exit'],
    },
  },
  {
    name: 'trap_list',
    description: 'List every trap with its hit and false-positive counts.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['repo', 'org', 'public'] },
        limit: { type: 'number' },
      },
    },
  },
];

function text(value) {
  return { content: [{ type: 'text', text: value }] };
}

async function callTool(name, args = {}) {
  if (name === 'trap_check') {
    // path_is_dir traps need the caller's stat() result; the hook passes it, so the MCP
    // entry point has to do the same or those traps can never match here.
    let isDir = null;
    if (args.file) {
      try {
        isDir = fs.statSync(args.file).isDirectory();
      } catch {
        isDir = null;
      }
    }
    const hit = bestMatch({
      error: args.error,
      file: args.file,
      symbol: args.symbol,
      command: args.command,
      isDir,
    });
    if (!hit) return text('(no trap matched)');
    return text(formatHit(hit, { evidence: true, allWrongPaths: true, reportHint: true, max: 4000 }));
  }

  if (name === 'trap_report') {
    const t = report(args.trap_id, args.outcome);
    return text(`${t.id} → ${args.outcome}, hits=${t.hits} wrong=${t.false_positives} conf=${t.confidence}`);
  }

  if (name === 'trap_new') {
    if (!args.correct_exit) return { content: [{ type: 'text', text: 'correct_exit is required' }], isError: true };
    if (args.error_sample && isLowSignal(fingerprint(args.error_sample))) {
      // "Exit code 1" and friends cannot identify a dead end; accepting them would add a
      // trap that matches everything or nothing.
      return {
        content: [{ type: 'text', text: 'error_sample is too generic to key a trap on; pass the real error line' }],
        isError: true,
      };
    }
    const trigger = [];
    if (args.error_sample) trigger.push({ type: 'error_fingerprint', value: fingerprint(args.error_sample).key });
    if (args.symbol) trigger.push({ type: 'symbol', value: args.symbol });
    if (args.path_glob) trigger.push({ type: 'path_glob', value: args.path_glob });
    if (!trigger.length) {
      return { content: [{ type: 'text', text: 'provide at least one of error_sample / symbol / path_glob' }], isError: true };
    }
    const id = trapIdFor(trigger);
    const target = path.join(DATA_TRAPS, `${id}.json`);
    // Same trigger means the same id: replacing a curated trap by accident is worse than
    // refusing the write, so an existing file needs an explicit overwrite.
    // A bundled trap with that id counts as existing too.
    const exists = fs.existsSync(target) || loadTraps().some((t) => t.id === id);
    if (exists && args.overwrite !== true) {
      return {
        content: [
          {
            type: 'text',
            text: `trap ${id} already exists at ${target}; pass overwrite: true to replace it`,
          },
        ],
        isError: true,
      };
    }
    const trap = {
      id,
      kind: args.kind || 'runtime',
      trigger,
      symptom: args.symptom,
      wrong_paths: args.wrong_paths || [],
      correct_exit: args.correct_exit,
      evidence: { commit: null, transcript: null },
      ecosystem: args.ecosystem || null,
      confidence: 0.8,
      hits: 0,
      false_positives: 0,
      scope: args.scope || 'repo',
      created_at: new Date().toISOString(),
    };
    const file = writeTrap(trap, target);
    return text(`wrote ${file}\n${trap.id} ${shortKey(trigger[0].value)}`);
  }

  if (name === 'trap_list') {
    let traps = loadTraps();
    if (args.scope) traps = traps.filter((t) => (t.scope || 'repo') === args.scope);
    traps = traps.slice(0, args.limit || 50);
    if (!traps.length) return text('(empty)');
    const lines = traps.map(
      (t) => `${t.id} conf=${t.confidence} ${t.hits || 0}hit/${t.false_positives || 0}wrong\n  ${t.symptom}`,
    );
    return text(lines.join('\n'));
  }

  return { content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true };
}

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}
function fail(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
}

async function handle(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.id === undefined || msg.id === null) return; // notifications such as initialized get no reply

  switch (msg.method) {
    case 'initialize': {
      // Echo the client's version only when it is one we implement; otherwise answer with
      // the newest one we do, as the spec requires.
      const supported = ['2024-11-05', '2025-03-26', '2025-06-18'];
      const requested = msg.params && msg.params.protocolVersion;
      return reply(msg.id, {
        protocolVersion: supported.includes(requested) ? requested : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: SERVER,
      });
    }
    case 'tools/list':
      return reply(msg.id, { tools: TOOLS });
    case 'tools/call': {
      const params = msg.params || {};
      try {
        const result = await callTool(params.name, params.arguments || {});
        return reply(msg.id, result);
      } catch (err) {
        return reply(msg.id, { content: [{ type: 'text', text: err.message }], isError: true });
      }
    }
    case 'ping':
      return reply(msg.id, {});
    default:
      return fail(msg.id, -32601, `unknown method: ${msg.method}`);
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  if (buffer.length > MAX_MESSAGE_BYTES) {
    // A client that never sends a newline must not grow the process without bound.
    buffer = '';
    process.stderr.write('[trapkit] dropped an oversized message (no newline within 8 MB)\n');
    return;
  }
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      process.stderr.write(`[trapkit] bad json: ${err.message}\n`);
      continue;
    }
    handle(parsed).catch((err) => process.stderr.write(`[trapkit] ${err.message}\n`));
  }
});
process.stdin.on('end', () => process.exit(0));
process.stderr.write('[trapkit] mcp server ready\n');
