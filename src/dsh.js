// Adapter: mine traps from PoD-lite's DSH session evidence instead of Claude Code
// transcripts. The pod plugin writes one JSON line per captured event to
// `<workspace>/.pod/events.jsonl`; tool calls and results are paired by callId, and the
// bounded preview is the only text available (raw payloads are hashed, not stored).
import fs from 'node:fs';

function parseArgs(preview) {
  if (typeof preview !== 'string' || !preview) return {};
  try {
    const value = JSON.parse(preview);
    return value && typeof value === 'object' ? value : {};
  } catch {
    // The preview is bounded and can be cut mid-JSON; an unparsed preview still leaves
    // the tool name and the error text for the fingerprint.
    return {};
  }
}

export function scanPodEvents(file) {
  const bySession = new Map();
  const pending = new Map(); // `${session}\0${callId}` -> tool call data
  let lineNo = 0;

  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    lineNo++;
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!record || record.v !== 1) continue;

    const session = String(record.sessionId || 'unknown');
    let steps = bySession.get(session);
    if (!steps) {
      steps = [];
      bySession.set(session, steps);
    }

    if (record.kind === 'tool_call') {
      pending.set(`${session}\0${record.callId}`, {
        tool: record.tool || 'unknown',
        input: parseArgs(record.argsPreview),
        useLine: lineNo,
      });
    } else if (record.kind === 'tool_result') {
      const use = pending.get(`${session}\0${record.callId}`) || {};
      steps.push({
        i: steps.length,
        tool: use.tool || record.tool || 'unknown',
        input: use.input || {},
        text: typeof record.outputPreview === 'string' ? record.outputPreview : '',
        isError: record.isError === true,
        line: lineNo,
        useLine: use.useLine || lineNo,
      });
    }
  }

  return [...bySession.entries()]
    .filter(([, steps]) => steps.length)
    .map(([session, steps]) => ({ session, steps }));
}
