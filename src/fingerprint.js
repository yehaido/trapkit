// Collapse an error message into a stable key: the same failure must map to the same
// key across machines, working directories and line numbers.
const ANSI = /\u001b\[[0-9;]*m/g;

const ERROR_PATTERNS = [
  /\b[A-Za-z_$][\w$]*(?:Error|Exception)\b/,
  // The full-width colon is accepted because localized Windows and JVM output uses it.
  /\berror\b\s*[:\uFF1A]/i,
  /\bE[A-Z]{3,}\b/,
  /\bexit code \d+/i,
  /\bcommand not found\b/i,
  /\bCannot find module\b/i,
  /\bMODULE_NOT_FOUND\b/,
  /\bTraceback \(most recent call last\)/,
  /\bpanic:/,
  /\bnpm ERR!/,
  /\berror TS\d+/,
  /\bHTTP\/[\d.]+"\s+[45]\d\d/,
  // Claude Code wraps tool failures in this tag; Edit failures often arrive without
  // is_error, so the wrapper itself has to count as an error signal.
  /<tool_use_error>/,
];

// Source lines mention ImportError, DataError and friends without being an error,
// so the match has to start at a statement keyword or comment to be ruled out.
function looksLikeSource(line) {
  const t = String(line)
    .replace(/^\S+?:\d+:/, '')
    .replace(/^\d+[:-]/, '')
    .trim();
  return /^(import|from|class|def|async def|raise|except|return|print\(|#|\/\/|\/\*|\*)/.test(t);
}

export function looksLikeError(text) {
  if (!text || String(text).length < 4) return false;
  const lines = String(text).replace(ANSI, '').slice(0, 4000).split(/\r?\n/).slice(0, 40);
  return lines.some((l) => {
    const t = l.trim();
    return t && !looksLikeSource(l) && ERROR_PATTERNS.some((re) => re.test(t));
  });
}

// Claude Code prefixes a failed Bash call with "Exit code 1"; the line that identifies
// the dead end sits further down (npm ERR!, the traceback, ...). Treating the wrapper as
// the error line keyed every failed shell call to `generic|Exit code #`, which is
// low-signal and can never match a trap.
const EXIT_ONLY = /^exit code \d+$/i;

export function firstErrorLine(text) {
  // The hook runs on every tool call, so the scan is capped: a Read result can be a
  // whole file and firstErrorLine would otherwise split and regex it line by line.
  const lines = String(text).replace(ANSI, '').slice(0, 64 * 1024).split(/\r?\n/);

  // A Python traceback opens with "Traceback..." and names the exception on its last
  // line, with source lines in between; scan from the bottom so source is never picked.
  if (lines.some((l) => /Traceback \(most recent call last\)/.test(l))) {
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (line && !looksLikeSource(line) && ERROR_PATTERNS.some((re) => re.test(line))) {
        return line.slice(0, 400);
      }
    }
  }

  let exitOnly = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (line && !looksLikeSource(line) && ERROR_PATTERNS.some((re) => re.test(line))) {
      if (EXIT_ONLY.test(line)) {
        if (exitOnly === null) exitOnly = line;
        continue;
      }
      return line.slice(0, 400);
    }
  }
  // Nothing better than the wrapper: keep the old behaviour rather than returning "".
  if (exitOnly !== null) return exitOnly.slice(0, 400);
  const fallback = lines.find((l) => l.trim() && !looksLikeSource(l));
  return (fallback || '').trim().slice(0, 400);
}

// Path masking is shared by normalize() and redactPaths(): the same failure must key
// identically on Windows and POSIX, and text that leaves the process must not carry
// local paths.
function maskPaths(s) {
  // Absolute paths: drive letter (both separators), UNC and POSIX. The leading
  // boundary keeps `https://…` from being read as an `s:/` drive path.
  s = s.replace(/(^|[\s'"`(])[A-Za-z]:[\\/][^\s'"`]+/g, '$1<path>');
  s = s.replace(/\\\\[^\s'"`]+/g, '<path>');
  // The boundary is required so the POSIX rule does not eat the tail of the
  // relative `src/a/b.ts`, which is handled below as a whole path.
  s = s.replace(/(^|[\s'"`(=])(?:\/[\w.@-]+){2,}/g, '$1<path>');
  // Relative paths carry no drive letter: Windows `src\a\b.ts` and POSIX
  // `src/a/b.ts` are the same file and must produce the same key.
  // Both forms keep the same separator count and require an extension: without the
  // extension the rule would mask prose like `and/or`, and with different counts
  // `src\a.ts` and `src/a.ts` would key differently on the two platforms.
  s = s.replace(/(?:[\w.@-]+\\)+[\w.@-]+\.[a-z0-9]+/gi, '<path>');
  s = s.replace(/(?:[\w.@-]+\/)+[\w.@-]+\.[a-z0-9]+/gi, '<path>');
  return s;
}

// Text that is about to be written into a draft or shown to another process: paths are
// the part that identifies a machine, so they are replaced before anything else.
export function redactPaths(text) {
  const s = String(text).replace(ANSI, '').trim();
  return maskPaths(s).replace(/\s+/g, ' ').slice(0, 200);
}

export function normalize(text) {
  let s = String(text).replace(ANSI, '').trim();

  // 1. Drop the "file:line:col - " prefix first, before any path replacement. Doing it
  //    after turns `C:\p\a.js:12:5 -` into `<path> -` (the drive rule eats :line:col)
  //    and `/p/a.js:12:5 -` into `<path>:#:# -`, so the same failure got two keys.
  //    The optional drive prefix matters: `C:` would otherwise stop the first
  //    character class before it reaches the separator.
  s = s.replace(/^(?:[A-Za-z]:)?[^\s:]*[\\/][^\s:]+:\d+(?::\d+)?\s*[-–—]\s*/, '');

  // 2. Every path form is masked by maskPaths().
  s = maskPaths(s);

  // 4. A position that follows a path is noise as well. The Windows drive rule swallows
  //    it with the path, but the POSIX rule stops at the colon and used to leave ":12:5"
  //    (later ":#:#") behind, so the same bug on two machines produced two keys.
  s = s.replace(/<path>:\d+(?::\d+)?/g, '<path>');

  s = s.replace(/\b0x[0-9a-f]+\b/gi, '<hex>');
  s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>');
  s = s.replace(/\d+(?:\.\d+)?/g, '#');
  s = s.replace(/\s+/g, ' ').replace(/^[:\s]+|[:\s]+$/g, '');
  return s.slice(0, 180);
}

function classify(line) {
  const named = line.match(/\b([A-Za-z_$][\w$]*(?:Error|Exception))\b/);
  if (named) return named[1];
  const errno = line.match(/\b(E[A-Z]{3,})\b/);
  if (errno) return errno[1];
  return 'generic';
}

export function fingerprint(text) {
  const line = firstErrorLine(text);
  const klass = classify(line);
  const norm = normalize(line);
  return { klass, norm, key: `${klass}|${norm}`, sample: line };
}

export function shortKey(key, max = 72) {
  const s = String(key);
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

// "Exit code 1" and bare "error" cannot distinguish one dead end from another,
// so they are excluded from the library and from coverage numbers.
export function isLowSignal(fp) {
  const n = fp.norm.toLowerCase().replace(/[^\p{L}<>#]+/gu, ' ').trim();
  if (n.length < 8) return true;
  return /^(exit code|error|failed|command failed|unknown|failed to|permission)\b/.test(n) && n.length < 26;
}
