import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { fingerprint } from './fingerprint.js';
import { DATA_ROOT, DATA_TRAPS, STATS_FILE, ensureDir, writeText } from './paths.js';

export const MATCH_THRESHOLD = 0.5;
// Fuzzy fingerprint matching: masking paths and positions removes the noise that used to
// keep unrelated errors apart, so the bar has to be high. 0.75 keeps a reworded version
// of the same error (>=0.85) and rejects a different module name in the same sentence.
const FUZZY_MIN = 0.75;

const OUTCOMES = new Set(['hit', 'wrong', 'miss']);

// One id scheme for every writer (promote, MCP trap_new): a trap is identified by its
// primary fingerprint, so the same dead end always lands on the same file.
export function trapIdFor(trigger) {
  const primary =
    trigger.find((t) => t.type === 'error_fingerprint')?.value || JSON.stringify(trigger);
  return `trap-${crypto.createHash('sha1').update(primary).digest('hex').slice(0, 8)}`;
}

// traps/ inside the package root, so the MCP server resolves the bundled library
// no matter which directory it was started from.
const PACKAGE_TRAPS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'traps');

export function trapDirs(cwd = process.cwd()) {
  // The bundled library is always readable; DATA_TRAPS (TRAPKIT_HOME or ~/.trapkit/traps)
  // holds user copies and every trap written at runtime.
  return [...new Set([PACKAGE_TRAPS, path.join(cwd, 'traps'), DATA_TRAPS])];
}

// hits/confidence are kept out of the trap definitions: stats live in the user data root,
// so reporting on a bundled trap (or a checkout under version control) never rewrites a
// file inside the package.
function readStats() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function loadTraps(cwd = process.cwd()) {
  // One trap per id: a user copy in DATA_TRAPS must shadow the bundled one instead of
  // being merged next to it, otherwise `report(id)` always lands on the package copy.
  const byId = new Map();
  const stats = readStats();
  for (const dir of trapDirs(cwd)) {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(dir, name);
      try {
        const trap = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (trap.status === 'draft') continue; // a draft has no confirmed exit yet
        trap._file = file;
        const st = stats[trap.id];
        if (st && typeof st === 'object') {
          for (const key of ['hits', 'false_positives', 'misses', 'confidence', 'updated_at']) {
            if (st[key] !== undefined) trap[key] = st[key];
          }
        }
        byId.set(trap.id, trap);
      } catch (err) {
        process.stderr.write(`[trapkit] skip ${file}: ${err.message}\n`);
      }
    }
  }
  return [...byId.values()];
}

export function writeTrap(trap, file) {
  // Runtime writes always land in the user data root: the package traps/ directory is
  // a read-only distribution, and a trap._file pointing there must not be modified.
  const target = file || path.join(DATA_TRAPS, `${trap.id}.json`);
  const clean = { ...trap };
  delete clean._file;
  ensureDir(path.dirname(target));
  writeText(target, `${JSON.stringify(clean, null, 2)}\n`);
  return target;
}

export function globToRegExp(glob) {
  const g = String(glob).replace(/\\/g, '/');
  let out = '^';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        i++;
        if (g[i + 1] === '/') {
          i++;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`${out}$`, 'i');
}

function tokenSet(text) {
  return new Set(
    String(text)
      .toLowerCase()
      .split(/[^a-z0-9<>#]+/)
      .filter((t) => t.length > 1),
  );
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

// `fpOverride` lets bestMatch() compute one fingerprint for the whole library instead of
// re-scanning the same error text once per trap.
export function score(trap, ctx, fpOverride) {
  const fp = fpOverride ?? (ctx.error ? fingerprint(ctx.error) : null);
  const haystack = [ctx.error, ctx.symbol, ctx.file, ctx.command].filter(Boolean).join(' ');
  let s = 0;
  const reasons = [];

  for (const trigger of trap.trigger || []) {
    if (trigger.type === 'error_fingerprint' && fp) {
      if (trigger.value === fp.key) {
        s += 0.95;
        reasons.push('fingerprint:exact');
      } else {
        const j = jaccard(tokenSet(trigger.value), tokenSet(fp.key));
        if (j >= FUZZY_MIN) {
          s += Math.min(0.8, 0.4 + (j - 0.55) * 1.4);
          reasons.push(`fingerprint:fuzzy ${j.toFixed(2)}`);
        } else if (
          fp.klass !== 'generic' &&
          trigger.value.startsWith(`${fp.klass}|`) &&
          j >= 0.35
        ) {
          // Same exception class with different wording, e.g. a SyntaxError reworded
          // by another runtime.
          s += 0.65;
          reasons.push(`fingerprint:class ${fp.klass}`);
        }
      }
    } else if (trigger.type === 'symbol') {
      // ctx.symbol is optional: the hook only receives error text, and the symbol is
      // normally quoted inside it.
      if (haystack.toLowerCase().includes(String(trigger.value).toLowerCase())) {
        s += 0.75;
        reasons.push('symbol');
      }
    } else if (trigger.type === 'path_glob' && ctx.file) {
      if (globToRegExp(trigger.value).test(String(ctx.file).replace(/\\/g, '/'))) {
        s += 0.35;
        reasons.push('path');
      }
    } else if (trigger.type === 'path_is_dir' && ctx.file) {
      // Supplied by the caller after stat(): a fact, not a similarity.
      if (ctx.isDir === true) {
        s += 0.95;
        reasons.push('path:is-dir');
      }
    } else if (trigger.type === 'command_pattern' && ctx.command) {
      try {
        if (new RegExp(trigger.value, 'i').test(ctx.command)) {
          s += 0.7;
          reasons.push('command');
        }
      } catch {
        // An invalid regex disables this single trigger.
      }
    }
  }

  if (!reasons.length) return { score: 0, reasons };

  // A command / path_glob hit is weak evidence on its own: it says "you are in the same
  // area", not "this is the same dead end". When the trap's real evidence is a
  // fingerprint, the weak triggers must not carry it over the threshold by themselves,
  // otherwise a healthy `npm install` matches an EPERM trap. path_is_dir stays strong:
  // it is a stat() fact, not a similarity.
  const strong = reasons.some(
    (r) => r.startsWith('fingerprint') || r === 'symbol' || r === 'path:is-dir',
  );
  const weakOnly = !strong && reasons.every((r) => r === 'command' || r === 'path');
  if (weakOnly && (trap.trigger || []).some((t) => t.type === 'error_fingerprint')) {
    return { score: 0, reasons };
  }

  const confidence = typeof trap.confidence === 'number' ? trap.confidence : 0.7;
  return { score: Math.min(1, s) * confidence, reasons };
}

// At most one match is returned: injecting three is the same as injecting none.
export function bestMatch(ctx, opts = {}) {
  const threshold = opts.threshold ?? MATCH_THRESHOLD;
  // Callers that score many contexts against the library (replay) pass the traps in so
  // the files are read once, and the error is fingerprinted once per call.
  const traps = opts.traps || loadTraps(opts.cwd);
  const fp = ctx.error ? fingerprint(ctx.error) : null;
  const scored = traps
    .map((trap) => ({ trap, ...score(trap, ctx, fp) }))
    .filter((x) => x.score >= threshold)
    .sort((a, b) => b.score - a.score);
  return scored[0] || null;
}

export function report(id, outcome) {
  if (!OUTCOMES.has(outcome)) {
    throw new Error(`invalid outcome: ${outcome} (expected hit|wrong|miss)`);
  }
  const trap = loadTraps().find((t) => t.id === id);
  if (!trap) throw new Error(`trap not found: ${id}`);

  trap.hits = trap.hits || 0;
  trap.false_positives = trap.false_positives || 0;
  trap.confidence = typeof trap.confidence === 'number' ? trap.confidence : 0.7;

  if (outcome === 'hit') {
    trap.hits += 1;
    trap.confidence = Math.min(0.99, Number((trap.confidence + 0.02).toFixed(2)));
  } else if (outcome === 'wrong') {
    trap.false_positives += 1;
    const rate = trap.false_positives / Math.max(1, trap.hits + trap.false_positives);
    // A trap that misfires often loses confidence faster than a clean hit gains it,
    // so a noisy trap falls below the threshold on its own.
    trap.confidence = Math.max(0.05, Number((trap.confidence - (rate > 0.2 ? 0.15 : 0.06)).toFixed(2)));
  } else {
    // A miss (the trap did not fire) is worth counting, but it is not evidence that the
    // trap is wrong: it must not move the confidence.
    trap.misses = (trap.misses || 0) + 1;
  }
  trap.updated_at = new Date().toISOString();

  // The trap definition is not touched — especially not the bundled, read-only copy.
  // The counters are merged back by loadTraps(), keyed by id.
  const stats = readStats();
  stats[trap.id] = {
    hits: trap.hits,
    false_positives: trap.false_positives,
    misses: trap.misses || 0,
    confidence: trap.confidence,
    updated_at: trap.updated_at,
  };
  ensureDir(DATA_ROOT);
  writeText(STATS_FILE, `${JSON.stringify(stats, null, 2)}\n`);
  return trap;
}
