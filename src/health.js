// doctor answers "is it installed correctly"; verify answers "does the data still hold".
// The most common support cost for a tool like this is environment setup, not logic,
// so both checks are cheap and run offline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadTraps, trapDirs, bestMatch } from './store.js';
import { collectTranscripts } from './scan.js';

const HOOK = fileURLToPath(new URL('./hook.js', import.meta.url));

const SETTINGS = path.join(os.homedir(), '.claude', 'settings.json');
const PROJECTS = path.join(os.homedir(), '.claude', 'projects');

function hookEntries() {
  if (!fs.existsSync(SETTINGS)) return [];
  try {
    const s = JSON.parse(fs.readFileSync(SETTINGS, 'utf8'));
    const out = [];
    for (const [event, list] of Object.entries(s.hooks || {})) {
      for (const entry of Array.isArray(list) ? list : []) {
        for (const h of entry.hooks || []) {
          if (String(h.command || '').includes('hook.js')) out.push({ event, command: h.command });
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function doctor() {
  const checks = [];
  const add = (name, ok, detail, hint) => checks.push({ name, ok, detail, hint });

  const major = Number(process.versions.node.split('.')[0]);
  add('node >= 18', major >= 18, `v${process.versions.node}`);

  let badJson = 0;
  for (const dir of trapDirs()) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
      try {
        JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      } catch {
        badJson += 1;
      }
    }
  }
  // loadTraps() applies the same filters as the rest of the CLI (drafts skipped, stats
  // merged), so doctor and list cannot disagree about what counts as usable.
  const traps = loadTraps();
  add('traps parse', badJson === 0, `${traps.length} usable${badJson ? `, ${badJson} broken` : ''}`);

  const hooks = hookEntries();
  add('hooks installed', hooks.length > 0, hooks.length ? `${hooks.length} entries` : 'none found', 'node src/cli.js install');

  const missingHooks = hooks.filter((h) => {
    const m = String(h.command).match(/"([^"]+hook\.js)"/);
    return m ? !fs.existsSync(m[1]) : true;
  });
  add(
    'hook path resolves',
    hooks.length > 0 && missingHooks.length === 0,
    missingHooks.length ? 'the script path inside the command does not exist' : 'ok',
    'node src/cli.js install',
  );

  add('transcripts readable', fs.existsSync(PROJECTS), PROJECTS, 'install Claude Code and run one session');

  let selfTest = false;
  try {
    selfTest = !!bestMatch({ error: "EISDIR: illegal operation on a directory, read 'x'" });
  } catch {
    selfTest = false;
  }
  add(
    'self-match works',
    selfTest,
    selfTest ? 'matched a known error' : 'no match; the library may be empty',
  );

  return checks;
}

export function verify() {
  const problems = [];
  const ids = new Set();
  // Several traps can reference the same session; reading it once per file is enough.
  const lineCounts = new Map();
  const linesIn = (file) => {
    if (!lineCounts.has(file)) lineCounts.set(file, fs.readFileSync(file, 'utf8').split('\n').length);
    return lineCounts.get(file);
  };
  // Transcripts live in per-project directories, so they are indexed by file name
  // rather than assumed to be flat.
  const sessions = new Map();
  try {
    for (const f of collectTranscripts(PROJECTS)) sessions.set(path.basename(f, '.jsonl'), f);
  } catch {
    // A missing directory is reported by doctor; here every session is simply unknown.
  }

  for (const trap of loadTraps()) {
    const where = trap.id || '(no id)';

    if (ids.has(trap.id)) problems.push({ level: 'error', where, msg: 'duplicate id' });
    ids.add(trap.id);

    if (!Array.isArray(trap.trigger) || !trap.trigger.length) {
      problems.push({ level: 'error', where, msg: 'empty trigger' });
    }
    if (!trap.correct_exit) {
      problems.push({ level: 'error', where, msg: 'missing correct_exit (a trap without an exit hurts the agent)' });
    }
    if (typeof trap.confidence === 'number' && (trap.confidence < 0 || trap.confidence > 1)) {
      problems.push({ level: 'error', where, msg: `confidence out of range: ${trap.confidence}` });
    }
    if (trap.status && trap.status !== 'active') {
      problems.push({ level: 'warn', where, msg: `status is not active: ${trap.status}` });
    }

    // Evidence has to stay traceable: the referenced session still exists and the line
    // number is inside it.
    const ev = trap.evidence?.transcript;
    if (!ev) {
      // Traps shared outside their origin repo carry no transcript reference: there is
      // nothing local to re-check, and the fingerprint is the reproducible part.
      if ((trap.scope || 'repo') === 'repo') {
        problems.push({ level: 'warn', where, msg: 'no transcript evidence to re-check' });
      }
      continue;
    }
    const m = String(ev).match(/^([\w-]+)#L(\d+)(?:-L(\d+))?$/);
    if (!m) {
      problems.push({ level: 'warn', where, msg: `evidence could not be parsed: ${ev}` });
      continue;
    }
    const [, session, from, to] = m;
    const file = sessions.get(session);
    if (!file) {
      problems.push({ level: 'warn', where, msg: `evidence session no longer exists: ${session.slice(0, 8)}…` });
      continue;
    }
    const lines = linesIn(file);
    if (Number(to || from) > lines) {
      problems.push({
        level: 'warn',
        where,
        msg: `evidence line out of range: L${to || from} > ${lines}`,
      });
    }
  }

  return problems;
}

export function hookLatency(runs = 15) {
  const samples = [];
  const payload = JSON.stringify({
    tool_name: 'Read',
    tool_input: { file_path: path.join(os.tmpdir(), 'x.txt') },
    tool_response: { is_error: true, content: "EISDIR: illegal operation on a directory, read 'x'" },
  });
  for (let i = 0; i < runs; i++) {
    const t0 = process.hrtime.bigint();
    spawnHook(payload);
    samples.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  samples.sort((a, b) => a - b);
  const at = (p) => samples[Math.min(samples.length - 1, Math.floor(samples.length * p))];

  // Baseline: start an empty node process the same way, which separates our own cost
  // from node startup.
  const base = [];
  for (let i = 0; i < Math.min(runs, 5); i++) {
    const t0 = process.hrtime.bigint();
    spawnSync(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    base.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  base.sort((a, b) => a - b);

  return {
    runs,
    p50: Number(at(0.5).toFixed(1)),
    p95: Number(at(0.95).toFixed(1)),
    min: Number(samples[0].toFixed(1)),
    bootP50: Number(base[Math.floor(base.length / 2)].toFixed(1)),
  };
}

function spawnHook(payload) {
  // A synchronous child process mirrors how the agent invokes the hook: one tool call
  // means one cold start.
  spawnSync(process.execPath, [HOOK, '--event', 'post'], {
    input: payload,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
}
