// Decide whether a trap could have fired before the first attempt failed.
// Only triggers that do not depend on the error text can do that, so those are the
// ones inspected; the result is an upper bound on pre-empted savings and ignores
// the cost of false positives.
import { globToRegExp } from './store.js';

const NOT_A_FACT = new Set(['error_fingerprint', 'symbol']);

export function preEmptible(trap, steps, beforeIdx, errText) {
  const facts = (trap.trigger || []).filter((t) => !NOT_A_FACT.has(t.type));
  if (!facts.length) return false;

  // Reading a directory is knowable from stat() before the call is made.
  if (facts.some((t) => t.type === 'path_is_dir') && /EISDIR|is a directory/i.test(errText || '')) {
    return true;
  }

  for (let i = beforeIdx - 1; i >= 0; i--) {
    const input = steps[i].input || {};
    const file = input.file_path || input.path || null;
    const command = typeof input.command === 'string' ? input.command : null;
    for (const t of facts) {
      try {
        if (t.type === 'command_pattern' && command && new RegExp(t.value, 'i').test(command)) return true;
        if (t.type === 'path_glob' && file && globToRegExp(t.value).test(file.replace(/\\/g, '/'))) return true;
      } catch {
        // A malformed trigger is skipped instead of aborting the whole replay.
      }
    }
  }
  return false;
}
