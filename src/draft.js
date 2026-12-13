// Turn mined candidates into draft traps. The machine reconstructs what went wrong,
// how many attempts it took and what finally fixed it; the human supplies
// correct_exit and approves.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DRAFTS, DATA_REJECTED, DATA_TRAPS, ensureDir, writeText } from './paths.js';
import { redactPaths } from './fingerprint.js';
import { trapIdFor } from './store.js';

// Rejected fingerprints bundled with the package are read-only history; the ones the
// user rejects are written to DATA_REJECTED.
const PACKAGE_REJECTED = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'rejected');

function rejectedIn(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      try {
        const t = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        return t.fingerprint || (t.trigger || []).find((x) => x.type === 'error_fingerprint')?.value || null;
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

// Rejected fingerprints are kept on disk, otherwise every later scan drafts the same
// dead end again.
export function rejectedFingerprints() {
  return new Set([...rejectedIn(DATA_REJECTED), ...rejectedIn(PACKAGE_REJECTED)]);
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Only conditions that are both stable and narrow enough to avoid false positives are
// inferred; when the attempts disagree, nothing is guessed.
export function inferTriggers(c) {
  const triggers = [{ type: 'error_fingerprint', value: c.fingerprint }];
  const attempts = c.attempts || [];

  // A command pattern is inferred when every attempt was Bash with the same first
  // token, e.g. npm install / python / pandoc.
  const cmds = attempts.map((a) => (a.command || '').trim().split(/\s+/)[0]).filter(Boolean);
  if (attempts.length >= 2 && cmds.length === attempts.length && new Set(cmds).size === 1) {
    triggers.push({ type: 'command_pattern', value: `^\\s*${escapeRegex(cmds[0])}\\b` });
  }

  // A path condition is only added when every file shares one extension; in a
  // multi-language repo it would not be portable.
  const files = (c.files || []).filter(Boolean);
  const exts = new Set(files.map((f) => (f.match(/\.([a-z0-9]+)$/i) || [])[1]).filter(Boolean));
  if (files.length >= 2 && exts.size === 1) {
    triggers.push({ type: 'path_glob', value: `**/*.${[...exts][0]}` });
  }

  // EISDIR is decidable with stat() before acting, so it costs no false positives.
  if (/EISDIR|is a directory/i.test(c.error_sample || '')) {
    triggers.push({ type: 'path_is_dir', value: true });
  }

  return triggers;
}

function buildWrongPaths(candidate) {
  const attempts = candidate.attempts || [];
  if (attempts.length < 2) return [];
  const tools = [...new Set(attempts.map((a) => a.tool))];
  if (tools.length !== 1) return [];
  const last = attempts[attempts.length - 1];
  const tail = last.preview ? ` (latest: ${last.preview})` : '';
  return [`${attempts.length} consecutive ${tools[0]} attempts on the same target, none of them worked${tail}`];
}

// The id comes from the command line and is joined into a path, so it is whitelisted
// before any read/write/unlink.
function draftPath(id) {
  // No dots or separators: `../` must not be able to leave DATA_DRAFTS.
  if (!/^draft-[\w-]+$/i.test(String(id))) throw new Error(`invalid draft id: ${id}`);
  return path.join(DATA_DRAFTS, `${id}.json`);
}

// A half-written or hand-edited draft must produce a message naming the file, not a raw
// SyntaxError stack from the CLI's top-level catch.
function readDraft(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`cannot read draft: ${file} (${err.message})`);
  }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error(`draft is not valid JSON: ${file} (${err.message})`);
  }
}

export function draftFromCandidates(candidates, opts = {}) {
  const minConf = opts.minConf ?? 0.6;
  const limit = opts.limit ?? 10;
  const rejected = rejectedFingerprints();
  const picked = candidates
    .filter((c) => c.confidence >= minConf && !rejected.has(c.fingerprint))
    .slice(0, limit);

  ensureDir(DATA_DRAFTS);
  const created = [];

  for (const c of picked) {
    const id = c.id.replace('cand-', 'draft-');
    const trap = {
      id,
      status: 'draft',
      kind: 'runtime',
      trigger: inferTriggers(c),
      // error_sample is the verbatim transcript line and may carry an absolute path;
      // a draft can be promoted into a shared library, so it is masked here.
      symptom: redactPaths(c.error_sample).slice(0, 120),
      wrong_paths: buildWrongPaths(c),
      correct_exit: '',
      fix_hint: c.fix
        ? redactPaths(`${c.fix.tool} ${c.fix.file || ''} ${c.fix.preview || ''}`).trim().slice(0, 200)
        : null,
      occurrences: c.occurrences,
      evidence: {
        commit: null,
        transcript: `${c.evidence.session}#L${c.evidence.lines[0]}-L${c.evidence.lines[1]}`,
      },
      ecosystem: null,
      confidence: 0.6,
      hits: 0,
      false_positives: 0,
      scope: 'repo',
      created_at: new Date().toISOString(),
    };
    writeText(path.join(DATA_DRAFTS, `${id}.json`), `${JSON.stringify(trap, null, 2)}\n`);
    created.push(trap);
  }
  return created;
}

export function approveDraft(id, exit, scope = 'repo') {
  const src = draftPath(id);
  if (!fs.existsSync(src)) throw new Error(`draft not found: ${src}`);
  if (!exit) throw new Error('--exit is required: a trap without an exit just sends the agent down another wrong path');

  const trap = readDraft(src);
  // Same id as promote() and trap_new(): same fingerprint, same file name, no duplicate
  // traps when a dead end arrives through two paths.
  trap.id = trapIdFor(trap.trigger || []);
  trap.correct_exit = exit;
  trap.status = 'active';
  trap.scope = scope;
  trap.confidence = 0.85;
  // The transcript reference points at this machine's session store; a trap can leave
  // the machine, so only the reproducible parts (fingerprint, symptom, exit) travel.
  trap.evidence = { commit: trap.evidence?.commit || null, transcript: null };
  delete trap.fix_hint;
  delete trap.occurrences;
  delete trap.needs_exit;
  trap.updated_at = new Date().toISOString();

  const dest = path.join(DATA_TRAPS, `${trap.id}.json`);
  if (fs.existsSync(dest)) {
    throw new Error(`trap ${trap.id} already exists at ${dest}; remove it before approving this draft again`);
  }
  ensureDir(DATA_TRAPS);
  writeText(dest, `${JSON.stringify(trap, null, 2)}\n`);
  fs.unlinkSync(src);
  return dest;
}

export function rejectDraft(id, reason) {
  const src = draftPath(id);
  if (!fs.existsSync(src)) throw new Error(`draft not found: ${src}`);

  const draft = readDraft(src);
  // Only the fingerprint and the decision are kept. A draft also carries local paths,
  // command text, file previews and session ids; the rejection stays in the user's data
  // root and is never committed.
  const trap = {
    id: draft.id,
    status: 'rejected',
    kind: draft.kind || 'runtime',
    trigger: (draft.trigger || []).filter((t) => t.type === 'error_fingerprint'),
    occurrences: draft.occurrences,
    rejected_reason: reason || null,
    rejected_at: new Date().toISOString(),
  };

  ensureDir(DATA_REJECTED);
  writeText(path.join(DATA_REJECTED, `${id}.json`), `${JSON.stringify(trap, null, 2)}\n`);
  fs.unlinkSync(src);
  return trap;
}

export function listDrafts() {
  if (!fs.existsSync(DATA_DRAFTS)) return [];
  const drafts = [];
  for (const f of fs.readdirSync(DATA_DRAFTS).filter((x) => x.endsWith('.json'))) {
    try {
      drafts.push(JSON.parse(fs.readFileSync(path.join(DATA_DRAFTS, f), 'utf8')));
    } catch (err) {
      // One half-written draft must not take `drafts` and `reject --all` down with it.
      process.stderr.write(`[trapkit] skip draft ${f}: ${err.message}\n`);
    }
  }
  return drafts;
}
