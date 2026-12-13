#!/usr/bin/env node
// Agent hook entry point: reads a hook event from stdin and, on a match, hands the
// conclusion back to the agent. Every failure path must exit 0 silently — a broken
// trap library must never interrupt the user's session.
import fs from 'node:fs';
import { bestMatch } from './store.js';
import { looksLikeError, fingerprint } from './fingerprint.js';
import { DATA_ROOT, EVENTS_FILE } from './paths.js';

const MAX_LOG_BYTES = 5 * 1024 * 1024;

const argv = process.argv.slice(2);
const eventIndex = argv.indexOf('--event');
// Anything but an explicit "pre" is a post event: a missing value must not turn into an
// undefined event that skips the error gate and blocks a healthy call.
const eventArg = eventIndex >= 0 && argv[eventIndex + 1] === 'pre' ? 'pre' : 'post';

// The hook is on the path of every tool call: a multi-MB tool_response must not be held
// in memory (and re-scanned) just because the client sent it.
const MAX_STDIN_BYTES = 256 * 1024;

function readStdin() {
  return new Promise((resolve) => {
    let buf = '';
    process.stdin.setEncoding('utf8');
    const done = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => done(buf), 3000); // some clients never close stdin
    timer.unref?.();
    process.stdin.on('data', (c) => {
      if (buf.length < MAX_STDIN_BYTES) buf += c;
    });
    process.stdin.on('end', () => done(buf));
    // A client that closes the pipe early raises 'error'; an unhandled one would make the
    // hook exit non-zero, which is exactly what this file must never do.
    process.stdin.on('error', () => done(buf));
  });
}

function collectText(value, depth = 0) {
  if (value == null || depth > 4) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((x) => collectText(x, depth + 1)).join('\n');
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    return Object.values(value).map((x) => collectText(x, depth + 1)).join('\n');
  }
  return '';
}

function formatHit(hit) {
  const t = hit.trap;
  const lines = [
    `[trapkit] this dead end was hit before (${t.id} · score ${hit.score.toFixed(2)})`,
    `symptom: ${t.symptom}`,
  ];
  if (Array.isArray(t.wrong_paths) && t.wrong_paths.length) {
    lines.push('do not:');
    for (const p of t.wrong_paths.slice(0, 2)) lines.push(`  - ${p}`);
  }
  lines.push(`instead: ${t.correct_exit}`);
  lines.push('(if this does not apply, call trap_report with outcome=wrong)');
  return lines.join('\n').slice(0, 900);
}

function logEvent(record) {
  try {
    fs.mkdirSync(DATA_ROOT, { recursive: true });
    // Keep the log bounded: one rotation is enough to preserve the recent history.
    try {
      if (fs.statSync(EVENTS_FILE).size > MAX_LOG_BYTES) {
        // rename() does not reliably replace an existing file on Windows.
        fs.rmSync(`${EVENTS_FILE}.1`, { force: true });
        fs.renameSync(EVENTS_FILE, `${EVENTS_FILE}.1`);
      }
    } catch {
      // No log file yet.
    }
    fs.appendFileSync(EVENTS_FILE, `${JSON.stringify(record)}\n`);
  } catch {
    // Logging is best effort and never blocks the response.
  }
}

async function main() {
  const raw = await readStdin();
  if (!raw.trim()) return;

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }

  const toolName = payload.tool_name || payload.toolName || 'unknown';
  const toolInput = payload.tool_input || payload.toolInput || {};
  const responseText = collectText(payload.tool_response || payload.toolResponse || payload.error);
  const error = payload.error ? String(payload.error) : responseText;

  // Read/Grep results are file content, not tool errors: a successful read of a file
  // that merely mentions "Cannot find module" must not be treated as a failure.
  const READ_LIKE = new Set(['Read', 'Grep', 'Glob']);

  if (eventArg === 'post') {
    const flagged = payload.tool_response?.is_error === true || payload.toolResponse?.is_error === true;
    if (!flagged) {
      if (READ_LIKE.has(toolName)) return;
      if (!looksLikeError(error.slice(0, 600))) return;
    }
  }

  const file = toolInput.file_path || toolInput.filePath || toolInput.path || null;
  const command = toolInput.command || null;

  // A pre event carries no error text. What can be known before the call is whether
  // the target path is a directory.
  let isDir = null;
  if (eventArg === 'pre' && file) {
    try {
      isDir = fs.statSync(file).isDirectory();
    } catch {
      isDir = null;
    }
  }

  const hit = bestMatch({ error, file, symbol: null, command, isDir });

  logEvent({
    ts: new Date().toISOString(),
    event: eventArg,
    tool: toolName,
    file,
    fingerprint: fingerprint(error).key,
    trap: hit ? hit.trap.id : null,
    score: hit ? Number(hit.score.toFixed(2)) : 0,
  });

  if (!hit) return;

  if (eventArg === 'pre') {
    // Before acting: ask instead of deny, so the decision stays with the user.
    process.stdout.write(
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'ask',
          permissionDecisionReason: formatHit(hit),
        },
      })}\n`,
    );
    return;
  }

  // After a failure: hand the conclusion back so the next attempt does not repeat it.
  process.stdout.write(`${JSON.stringify({ decision: 'block', reason: formatHit(hit) })}\n`);
}

main()
  .catch(() => {})
  .finally(() => {
    // Let stdout flush: process.exit() can truncate a piped decision on Windows.
    process.exitCode = 0;
  });
