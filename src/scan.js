// Mine candidate traps from agent transcripts: a fingerprint that fires at least
// twice and is later followed by a successful edit on the same file is treated as
// a dead end worth recording.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { fingerprint, looksLikeError, shortKey, isLowSignal } from './fingerprint.js';

const FIX_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'ApplyPatch']);
const WINDOW = 40;

function flatten(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((x) => (typeof x === 'string' ? x : x && typeof x.text === 'string' ? x.text : ''))
      .join('\n');
  }
  if (content && typeof content === 'object') return content.text || JSON.stringify(content);
  return '';
}

function fileOf(input) {
  if (!input || typeof input !== 'object') return null;
  return input.file_path || input.filePath || input.path || input.notebook_path || null;
}

// Structural facts only; file content never reaches a candidate or draft. A preview
// that quotes the text would leak user data and turn a behavioural note into a
// content summary.
function preview(input) {
  if (!input || typeof input !== 'object') return null;
  const bits = [];
  if (typeof input.old_string === 'string') bits.push(`old_string(${input.old_string.length} chars)`);
  if (typeof input.new_string === 'string') bits.push(`new_string(${input.new_string.length} chars)`);
  if (typeof input.content === 'string') bits.push(`content(${input.content.length} chars)`);
  if (input.replace_all === true) bits.push('replace_all');
  // Command text can carry tokens and local paths, so only the fact that a command was
  // used is kept; the draft renders it as a structural marker.
  if (typeof input.command === 'string') bits.push('cmd');
  return bits.join(' ') || null;
}

export async function scanFile(file) {
  const session = path.basename(file, '.jsonl');
  const uses = new Map();
  const steps = [];
  let lineNo = 0;

  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    lineNo++;
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const content = obj && obj.message && obj.message.content;
    if (!Array.isArray(content)) continue;

    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_use') {
        uses.set(block.id, { tool: block.name || 'unknown', input: block.input || {}, useLine: lineNo });
      } else if (block.type === 'tool_result') {
        const use = uses.get(block.tool_use_id) || {};
        const text = flatten(block.content);
        // Trust is_error first, but an interrupted tool call also sets is_error while
        // carrying a partial file body, so the text has to look like an error as well.
        // Read/Grep/Glob results are the likeliest to contain source text, hence the
        // stricter check for them.
        const head = text.slice(0, 300);
        const toolName = use.tool || 'unknown';
        const readLike = toolName === 'Read' || toolName === 'Grep' || toolName === 'Glob';
        const tagged = head.trimStart().startsWith('<tool_use_error>');
        const isError =
          block.is_error === true
            ? looksLikeError(head) || tagged || (!readLike && text.length < 600)
            : block.is_error === undefined && text.length < 1500 && looksLikeError(head);
        steps.push({
          i: steps.length,
          tool: use.tool || 'unknown',
          input: use.input || {},
          text,
          isError,
          line: lineNo,
          useLine: use.useLine || lineNo,
        });
      }
    }
  }

  return { session, steps };
}

export function mineCandidates(sessions, opts = {}) {
  const minOccurrences = Math.max(2, Number(opts.minOccurrences) || 2);
  const groups = new Map();

  for (const { session, steps } of sessions) {
    for (const step of steps) {
      if (!step.isError || !step.text) continue;
      const fp = fingerprint(step.text);
      if (!fp.sample) continue;
      if (isLowSignal(fp)) continue;
      const entry = groups.get(fp.key) || { fp, hits: [] };
      entry.hits.push({ session, step, steps });
      groups.set(fp.key, entry);
    }
  }

  const candidates = [];
  for (const [key, entry] of groups) {
    if (entry.hits.length < minOccurrences) continue;

    const hits = entry.hits;
    const last = hits[hits.length - 1];
    const after = last.steps.slice(last.step.i + 1, last.step.i + 1 + WINDOW);

    const normalizePath = (p) => String(p).replace(/\\/g, '/').toLowerCase();
    const failingFiles = new Set(
      hits.map((h) => fileOf(h.step.input)).filter(Boolean).map(normalizePath),
    );
    const isEdit = (s) => !s.isError && FIX_TOOLS.has(s.tool);
    // The fix has to land on the same file, otherwise the candidate is honestly marked
    // needs_exit instead of passing off an unrelated edit as the exit.
    const fix =
      after.find(
        (s) => isEdit(s) && fileOf(s.input) && failingFiles.has(normalizePath(fileOf(s.input))),
      ) || null;

    const files = [...new Set(hits.map((h) => fileOf(h.step.input)).filter(Boolean))].slice(0, 5);
    const toolsTried = [...new Set(hits.map((h) => h.step.tool))];
    const sessionsInvolved = [...new Set(hits.map((h) => h.session))];

    let confidence = 0.45;
    if (hits.length >= 3) confidence += 0.2;
    else if (hits.length === 2) confidence += 0.1;
    if (fix) confidence += 0.25;
    if (files.length) confidence += 0.05;

    candidates.push({
      id: `cand-${crypto.createHash('sha1').update(key).digest('hex').slice(0, 6)}`,
      status: fix ? 'candidate' : 'needs_exit',
      fingerprint: key,
      fingerprint_short: shortKey(key),
      error_sample: entry.fp.sample,
      occurrences: hits.length,
      tools_tried: toolsTried,
      files,
      fix: fix
        ? { tool: fix.tool, file: fileOf(fix.input), preview: preview(fix.input), after_error_step: fix.i - last.step.i }
        : null,
      // Trail of the failed attempts: enough to restate the wrong path when drafting,
      // so the human only has to supply the exit.
      attempts: hits.slice(-3).map((h) => ({
        tool: h.step.tool,
        file: fileOf(h.step.input),
        // Only the first token: draft/promote infer a command prefix from it, and the
        // rest of a command line (tokens, URLs, absolute paths) must not be persisted
        // in candidates.json.
        command:
          typeof h.step.input.command === 'string'
            ? h.step.input.command.trim().split(/\s+/)[0] || null
            : null,
        preview: preview(h.step.input),
      })),
      evidence: {
        session: last.session,
        sessions: sessionsInvolved,
        lines: [Math.min(last.step.useLine, last.step.line), Math.max(last.step.useLine, last.step.line)],
      },
      confidence: Number(Math.min(0.95, confidence).toFixed(2)),
    });
  }

  return candidates.sort((a, b) => b.confidence - a.confidence || b.occurrences - a.occurrences);
}

export function collectTranscripts(dir) {
  const out = [];
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith('.jsonl')) out.push(full);
    }
  };
  walk(dir);
  return out;
}
