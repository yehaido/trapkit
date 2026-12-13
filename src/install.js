// Write the hooks into ~/.claude/settings.json.
// No absolute path from the author's machine is hard-coded: the command is built from
// process.execPath plus the package directory, so a clone works right after install.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(PKG, 'src', 'hook.js');

const EVENTS = [
  { key: 'PostToolUse', event: 'post', matcher: 'Edit|Write|MultiEdit|Bash|Read|Grep|Glob' },
  { key: 'PreToolUse', event: 'pre', matcher: 'Edit|Write|MultiEdit|Bash|Read' },
];

function settingsPath() {
  return path.join(os.homedir(), '.claude', 'settings.json');
}

function command(event) {
  return `"${process.execPath}" "${HOOK}" --event ${event}`;
}

// Only entries this tool wrote are recognised, so uninstall leaves every other hook
// of the user alone. The absolute path of *this* package's hook.js is the identity:
// matching a generic suffix such as "src/hook.js" claimed (and deleted) other tools'
// hooks. Slashes are normalised and the comparison is case-insensitive because the
// same install can be written with either separator and Windows paths vary in case.
const HOOK_KEY = path.resolve(HOOK).replace(/\\/g, '/').toLowerCase();

function isOurHook(hook) {
  const s = JSON.stringify(hook).replace(/\\\\/g, '/').toLowerCase();
  return s.includes(HOOK_KEY);
}

function readSettings(file) {
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${file} is not valid JSON (${err.message}); fix it or restore ${file}.bak-trapkit before running install/uninstall.`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${file} must contain a JSON object`);
  }
  return parsed;
}

// Remove only this package's hooks from each entry and drop entries that become empty.
// Filtering whole entries would delete a command the user added next to ours inside the
// same matcher entry.
function stripOurs(entries) {
  const out = [];
  let removed = 0;
  for (const entry of entries) {
    const hooks = Array.isArray(entry?.hooks) ? entry.hooks : [];
    const kept = hooks.filter((h) => !isOurHook(h));
    removed += hooks.length - kept.length;
    if (hooks.length && !kept.length) continue;
    out.push(kept.length === hooks.length ? entry : { ...entry, hooks: kept });
  }
  return { entries: out, removed };
}

export function installHooks(opts = {}) {
  const file = settingsPath();
  const existed = fs.existsSync(file);
  const settings = readSettings(file);
  settings.hooks = settings.hooks || {};

  const added = [];
  for (const e of EVENTS) {
    const list = Array.isArray(settings.hooks[e.key]) ? settings.hooks[e.key] : [];
    const { entries } = stripOurs(list); // idempotent: drop the previous hook
    settings.hooks[e.key] = [
      ...entries,
      // timeout bounds a hung hook: the agent waits for this process on every tool call.
      { matcher: e.matcher, hooks: [{ type: 'command', command: command(e.event), timeout: 10 }] },
    ];
    added.push(`${e.key}(${e.matcher})`);
  }

  if (opts.dryRun) {
    return { file, added, dryRun: true, preview: JSON.stringify({ hooks: settings.hooks }, null, 2) };
  }

  const backup = `${file}.bak-trapkit`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Keep the first backup: the second install must not overwrite the real original
  // with a file that already contains trapkit entries.
  if (existed && !fs.existsSync(backup)) fs.copyFileSync(file, backup);
  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
  return { file, added, backup: existed ? backup : null };
}

export function uninstallHooks() {
  const file = settingsPath();
  if (!fs.existsSync(file)) return { file, removed: 0 };

  const settings = readSettings(file);
  if (!settings.hooks) return { file, removed: 0 };

  let removed = 0;
  for (const e of EVENTS) {
    if (!Array.isArray(settings.hooks[e.key])) continue;
    const result = stripOurs(settings.hooks[e.key]);
    removed += result.removed;
    settings.hooks[e.key] = result.entries;
    if (!result.entries.length) delete settings.hooks[e.key];
  }
  if (!Object.keys(settings.hooks).length) delete settings.hooks;

  // Nothing of ours was there: leave the user's file byte-for-byte untouched.
  if (!removed) return { file, removed: 0 };

  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
  return { file, removed };
}
