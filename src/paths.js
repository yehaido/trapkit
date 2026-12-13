// One writable data root for everything the user creates: traps, drafts, rejected
// fingerprints, statistics and the event log. The package directory itself stays
// read-only, so a global install survives an upgrade and a read-only install (npx,
// Program Files) never crashes on a write.
//
// TRAPKIT_HOME overrides the root; otherwise it is ~/.trapkit. The value is read once
// at import time, so a test that needs another root sets the variable before importing
// any module that touches disk.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DATA_ROOT = process.env.TRAPKIT_HOME || path.join(os.homedir(), '.trapkit');
export const DATA_TRAPS = path.join(DATA_ROOT, 'traps');
export const DATA_DRAFTS = path.join(DATA_ROOT, 'drafts');
export const DATA_REJECTED = path.join(DATA_ROOT, 'rejected');
export const EVENTS_FILE = path.join(DATA_ROOT, 'events.jsonl');
export const STATS_FILE = path.join(DATA_ROOT, 'stats.json');

// Readable failure instead of a bare EACCES/EROFS stack: the path is the actionable
// part when the data root is not writable.
export function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw new Error(`cannot create ${dir}: ${err.message} (set TRAPKIT_HOME to a writable directory)`);
  }
}

export function writeText(file, content) {
  // Write-then-rename: a crash or a concurrent reader sees either the old file or the new
  // one, never a truncated JSON document.
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Best effort: the original error is the one worth reporting.
    }
    throw new Error(`cannot write ${file}: ${err.message} (set TRAPKIT_HOME to a writable directory)`);
  }
}
