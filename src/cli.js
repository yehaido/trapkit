#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { scanFile, mineCandidates, collectTranscripts } from './scan.js';
import { scanPodEvents } from './dsh.js';
import { bestMatch, loadTraps, report, writeTrap, trapDirs, trapIdFor } from './store.js';
import { DATA_TRAPS } from './paths.js';
import { preEmptible } from './preempt.js';
import { installHooks, uninstallHooks } from './install.js';
import { doctor, verify, hookLatency } from './health.js';
import { draftFromCandidates, approveDraft, rejectDraft, listDrafts } from './draft.js';
import { shortKey, fingerprint, isLowSignal, redactPaths } from './fingerprint.js';

const argv = process.argv.slice(2);
const cmd = argv[0] || 'help';
const rest = argv.slice(1);

function flag(name, fallback = null) {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 && rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[i + 1] : fallback;
}
function has(name) {
  return rest.includes(`--${name}`);
}
// Flags that take no value; every other `--flag` consumes the next token. Without this,
// `report --json <id>` dropped the id and failed with a usage error.
const BOOLEAN_FLAGS = new Set(['json', 'all', 'dry-run', 'help', 'version']);
function positional() {
  const out = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg.startsWith('--')) {
      if (!BOOLEAN_FLAGS.has(arg.slice(2))) i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

async function doScan() {
  const dir = flag('dir', path.join(os.homedir(), '.claude', 'projects'));
  const pod = flag('pod');
  const out = flag('out', 'candidates.json');
  const minRaw = flag('min', '2');
  const min = Number(minRaw);
  if (!Number.isInteger(min) || min < 1) {
    console.error(`--min must be a positive integer (got ${minRaw})`);
    process.exit(1);
  }

  const sessions = [];
  let files = [];
  if (pod) {
    // DSH evidence from the pod-lite plugin: tool calls and results are paired by callId,
    // and only the bounded preview is available (payloads are hashed, never stored).
    const podFile = path.resolve(pod);
    if (!fs.existsSync(podFile)) {
      console.error(`pod events not found: ${podFile}\npass --pod <path to .pod/events.jsonl>.`);
      process.exit(1);
    }
    sessions.push(...scanPodEvents(podFile));
    if (!sessions.length) {
      console.error(`no captured tool events in ${podFile}`);
      process.exit(1);
    }
  } else {
    if (!fs.existsSync(dir)) {
      console.error(`transcript directory not found: ${dir}\npass --dir with a directory containing .jsonl files.`);
      process.exit(1);
    }
    files = collectTranscripts(dir);
    if (!files.length) {
      console.error(`no .jsonl files under ${dir}`);
      process.exit(1);
    }
    for (const file of files) {
      try {
        sessions.push(await scanFile(file));
      } catch (err) {
        console.error(`skipped ${file}: ${err.message}`);
      }
    }
  }

  const candidates = mineCandidates(sessions, { minOccurrences: min });
  fs.writeFileSync(out, `${JSON.stringify(candidates, null, 2)}\n`);

  if (has('json')) {
    console.log(JSON.stringify(candidates, null, 2));
    return;
  }

  const toolCalls = sessions.reduce((n, s) => n + s.steps.length, 0);
  const errors = sessions.reduce((n, s) => n + s.steps.filter((x) => x.isError).length, 0);
  const source = pod ? `${sessions.length} pod session(s)` : `${files.length} sessions`;
  console.log(`scanned ${source} / ${toolCalls} tool calls / ${errors} errors`);
  console.log(`candidates: ${candidates.length} → ${out}\n`);

  candidates.slice(0, 12).forEach((c, i) => {
    console.log(`[${i + 1}] ${c.id}  ${c.occurrences}x  conf=${c.confidence}  ${c.status}`);
    console.log(`    ${c.fingerprint_short}`);
    console.log(`    files: ${c.files.join(', ') || '(none)'}  tools: ${c.tools_tried.join('/')}`);
    if (c.fix) console.log(`    fix: ${c.fix.tool} ${c.fix.file || ''} (${c.fix.after_error_step} steps after the error)`);
    else console.log('    fix: none found → correct_exit has to be written by hand');
    console.log(`    evidence: ${c.evidence.session}:L${c.evidence.lines[0]}-L${c.evidence.lines[1]}`);
  });

  console.log(`\nnext: node src/cli.js promote --from ${out} --index 0 --exit "what actually works …"`);
}

function doList() {
  const traps = loadTraps();
  if (has('json')) {
    console.log(JSON.stringify(traps.map(({ _file, ...t }) => t), null, 2));
    return;
  }
  if (!traps.length) {
    console.log('no traps. Mine them with scan, or write one with trap_new.');
    return;
  }
  console.log(`${traps.length} traps (directories: ${trapDirs().join(' | ')})\n`);
  for (const t of traps) {
    const rate = t.hits ? `${t.hits} hit / ${t.false_positives || 0} wrong` : 'never matched';
    console.log(`${t.id}  conf=${t.confidence}  ${rate}  [${t.scope || 'repo'}]`);
    console.log(`  ${t.symptom}`);
    for (const trigger of t.trigger || []) console.log(`  · ${trigger.type}: ${shortKey(trigger.value, 90)}`);
    console.log(`  → ${t.correct_exit}`);
  }
}

function doCheck() {
  const error = flag('error');
  const file = flag('file');
  const symbol = flag('symbol');
  const command = flag('command');
  if (!error && !file && !symbol && !command) {
    console.error('provide at least one of --error / --file / --symbol / --command');
    process.exit(1);
  }

  const hit = bestMatch({ error, file, symbol, command });
  if (has('json')) {
    console.log(JSON.stringify(hit ? { hit: true, id: hit.trap.id, score: hit.score, reasons: hit.reasons, trap: hit.trap } : { hit: false }, null, 2));
    return;
  }
  if (!hit) {
    console.log('(no trap matched)');
    return;
  }
  const t = hit.trap;
  console.log(`HIT ${t.id}  score=${hit.score.toFixed(2)}  (${hit.reasons.join(', ')})`);
  console.log(`symptom: ${t.symptom}`);
  if (t.wrong_paths && t.wrong_paths.length) {
    console.log('do not:');
    for (const p of t.wrong_paths) console.log(`  - ${p}`);
  }
  console.log(`instead: ${t.correct_exit}`);
  if (t.evidence && (t.evidence.commit || t.evidence.transcript)) {
    console.log(`evidence: ${t.evidence.commit || ''} ${t.evidence.transcript || ''}`.trim());
  }
}

function doReport() {
  const [id] = positional();
  const outcome = flag('outcome', 'hit');
  if (!id) {
    console.error('usage: node src/cli.js report <trap-id> --outcome hit|wrong|miss');
    process.exit(1);
  }
  if (!['hit', 'wrong', 'miss'].includes(outcome)) {
    console.error(`--outcome must be one of hit|wrong|miss (got ${outcome})`);
    process.exit(1);
  }
  const t = report(id, outcome);
  console.log(
    `${t.id} → ${outcome}, hits=${t.hits} wrong=${t.false_positives} misses=${t.misses || 0} conf=${t.confidence}`,
  );
}

function doPromote() {
  const from = flag('from', 'candidates.json');
  const index = Number(flag('index', '0'));
  const exit = flag('exit');
  const symptom = flag('symptom');
  const wrong = flag('wrong');
  const symbol = flag('symbol');
  const ecosystem = flag('ecosystem');
  const kind = flag('kind', 'runtime');

  if (!exit) {
    console.error('--exit "what actually works" is required, otherwise the trap just sends the agent down another wrong path.');
    process.exit(1);
  }
  if (!fs.existsSync(from)) {
    console.error(`candidate file not found: ${from} (run scan first)`);
    process.exit(1);
  }
  let candidates;
  try {
    candidates = JSON.parse(fs.readFileSync(from, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    console.error(`cannot parse ${from}: ${err.message} (re-run scan)`);
    process.exit(1);
  }
  const cand = candidates[index];
  if (!cand) {
    console.error(`no candidate at index ${index} (indexes start at 0)`);
    process.exit(1);
  }

  const trigger = [
    { type: 'error_fingerprint', value: cand.fingerprint },
    ...(symbol ? [{ type: 'symbol', value: symbol }] : []),
  ];
  const id = trapIdFor(trigger);
  const target = path.join(DATA_TRAPS, `${id}.json`);
  // A copy inside the package counts too: writing the same id under the data root would
  // leave two traps with one id and only one of them ever matching.
  if (fs.existsSync(target) || loadTraps().some((t) => t.id === id)) {
    console.error(`trap ${id} already exists at ${target}; remove it before promoting the same fingerprint again.`);
    process.exit(1);
  }

  const trap = {
    id,
    kind,
    trigger,
    // candidates.json holds the verbatim transcript line, which may contain a local
    // path; a trap can be copied into a repository's traps/ directory.
    symptom: symptom || redactPaths(cand.error_sample).slice(0, 160),
    wrong_paths: wrong ? [wrong] : [],
    correct_exit: exit,
    evidence: {
      commit: null,
      transcript: `${cand.evidence.session}#L${cand.evidence.lines[0]}-L${cand.evidence.lines[1]}`,
    },
    ecosystem: ecosystem || null,
    // A hand-written exit starts higher than a mined one: a human confirmed it.
    confidence: Math.max(cand.confidence, 0.85),
    hits: 0,
    false_positives: 0,
    scope: 'repo',
    created_at: new Date().toISOString(),
  };

  const file = writeTrap(trap);
  console.log(`wrote ${file}`);
  // Never echo the sample into a command line: it is untrusted tool output and could
  // close the quote and turn the hint into something the user is told to execute.
  console.log('try: node src/cli.js check --error "<paste the error line here>"');
}

// Coverage over real history. A pre-emptible trap means the condition is knowable
// before the first attempt, so even the first failure could be avoided.
async function doReplay() {
  const pod = flag('pod');
  // One read of the library for the whole replay: bestMatch() would otherwise reload it
  // for every error group.
  const traps = loadTraps();
  const sessions = [];
  if (pod) {
    const podFile = path.resolve(pod);
    if (!fs.existsSync(podFile)) {
      console.error(`pod events not found: ${podFile}\npass --pod <path to .pod/events.jsonl>.`);
      process.exit(1);
    }
    sessions.push(...scanPodEvents(podFile));
  } else {
    const dir = flag('dir', path.join(os.homedir(), '.claude', 'projects'));
    if (!fs.existsSync(dir)) {
      console.error(`transcript directory not found: ${dir}\npass --dir with a directory containing .jsonl files.`);
      process.exit(1);
    }
    const files = collectTranscripts(dir);
    for (const file of files) {
      try {
        sessions.push(await scanFile(file));
      } catch {
        // One unreadable session does not invalidate the totals.
      }
    }
  }

  let total = 0;
  let lowSignal = 0;
  let intercepted = 0;
  let savedTries = 0;
  const perTrap = new Map(); // trapId -> {occ, groups, saved, pre}
  const uncovered = new Map(); // fingerprint -> {occ, groups}

  for (const { steps } of sessions) {
    // Group by session x fingerprint first: repeating the same wall inside one session
    // is what actually wastes attempts.
    const groups = new Map();
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (!step.isError || !step.text) continue;
      total += 1;
      const fp = fingerprint(step.text);
      if (isLowSignal(fp)) {
        lowSignal += 1; // "Exit code 1" cannot identify a dead end, so it leaves the denominator
        continue;
      }
      const g = groups.get(fp.key) || { key: fp.key, count: 0, firstIdx: i, last: step };
      g.count += 1;
      g.last = step;
      groups.set(fp.key, g);
    }

    for (const g of groups.values()) {
      const input = g.last.input || {};
      const hit = bestMatch(
        {
          error: g.last.text,
          file: input.file_path || input.path || null,
          command: input.command || null,
        },
        { traps },
      );
      if (hit) {
        intercepted += g.count;
        // The first attempt is usually unavoidable; when the condition is decidable
        // beforehand it is not.
        const pre = preEmptible(hit.trap, steps, g.firstIdx, g.last.text);
        const saved = pre ? g.count : g.count - 1;
        savedTries += saved;
        const cur = perTrap.get(hit.trap.id) || { occ: 0, groups: 0, saved: 0, pre: 0 };
        cur.occ += g.count;
        cur.groups += 1;
        cur.saved += saved;
        if (pre) cur.pre += 1;
        perTrap.set(hit.trap.id, cur);
      } else {
        const cur = uncovered.get(g.key) || { occ: 0, groups: 0 };
        cur.occ += g.count;
        cur.groups += 1;
        uncovered.set(g.key, cur);
      }
    }
  }

  const actionable = total - lowSignal;
  const rate = actionable ? ((intercepted / actionable) * 100).toFixed(1) : '0.0';
  console.log(
    `replayed ${sessions.length} sessions / ${total} errors: ${intercepted} of ${actionable} actionable intercepted (coverage ${rate}%)`,
  );
  console.log(`plus ${lowSignal} low-signal errors (e.g. "Exit code 1") that cannot be told apart`);

  if (perTrap.size) {
    console.log(`\nby savings (a repeat inside one session is an attempt that could be skipped, total ~${savedTries}):`);
    const rows = [...perTrap.entries()].sort((a, b) => b[1].saved - a[1].saved);
    for (const [id, s] of rows) {
      const avg = (s.occ / s.groups).toFixed(1);
      const preTag = s.pre ? ` (${s.pre}/${s.groups} groups pre-emptible)` : '';
      console.log(`  ${id.padEnd(26)} fired ${s.occ}x / avg ${avg} → saves ~${s.saved}${preTag}`);
    }
  }

  const top = [...uncovered.entries()]
    .map(([key, s]) => ({ key, ...s, avg: s.occ / s.groups, worth: s.occ - s.groups }))
    .sort((a, b) => b.worth - a.worth)
    .slice(0, 8);
  if (top.length) {
    console.log('\nuncovered but worth adding (by savings):');
    for (const t of top) {
      console.log(`  saves ~${t.worth} (${t.occ}x / avg ${t.avg.toFixed(1)})  ${shortKey(t.key, 76)}`);
    }
  }
}

function doDraft() {
  const from = flag('from', 'candidates.json');
  if (!fs.existsSync(from)) {
    console.error(`${from} not found (run scan first)`);
    process.exit(1);
  }
  let candidates;
  try {
    candidates = JSON.parse(fs.readFileSync(from, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    console.error(`cannot parse ${from}: ${err.message} (re-run scan)`);
    process.exit(1);
  }
  // Fingerprints already covered by an active trap are not drafted again.
  const covered = new Set(
    loadTraps().flatMap((t) =>
      (t.trigger || []).filter((x) => x.type === 'error_fingerprint').map((x) => x.value),
    ),
  );
  const fresh = candidates.filter((c) => !covered.has(c.fingerprint));

  const drafts = draftFromCandidates(fresh, {
    minConf: Number(flag('min-conf', '0.6')),
    limit: Number(flag('limit', '10')),
  });

  if (!drafts.length) {
    console.log('no candidate reached the confidence threshold.');
    return;
  }
  console.log(`drafted ${drafts.length} traps (not matched until approved)\n`);
  for (const d of drafts) {
    console.log(`${d.id}  ${d.occurrences}x`);
    console.log(`  symptom: ${d.symptom}`);
    if (d.wrong_paths.length) for (const p of d.wrong_paths) console.log(`  wrong path: ${p}`);
    console.log(`  fix hint: ${d.fix_hint || '(no successful edit on the same file was found)'}`);
    console.log(`  evidence: ${d.evidence.transcript}`);
  }
  console.log('\npick one and add the exit: node src/cli.js approve <draft-id> --exit "what actually works …"');
}

function doApprove() {
  const [id] = positional();
  const exit = flag('exit');
  if (!id) {
    console.error('usage: node src/cli.js approve <draft-id> --exit "what actually works"');
    process.exit(1);
  }
  if (!exit) {
    console.error('--exit "what actually works" is required: a trap without an exit just sends the agent down another wrong path.');
    process.exit(1);
  }
  const dest = approveDraft(id, exit, flag('scope', 'repo'));
  console.log(`approved and wrote ${dest}`);
}

function doReject() {
  const reason = flag('reason');
  if (has('all')) {
    const drafts = listDrafts();
    if (!drafts.length) {
      console.log('no drafts waiting for review.');
      return;
    }
    for (const d of drafts) {
      const t = rejectDraft(d.id, reason);
      console.log(`${t.id} → rejected${reason ? ` (${reason})` : ''}`);
    }
    return;
  }
  const [id] = positional();
  if (!id) {
    console.error('usage: node src/cli.js reject <draft-id> --reason "why this is not a dead end" | --all');
    process.exit(1);
  }
  const t = rejectDraft(id, reason);
  console.log(`${t.id} → rejected${reason ? ` (${reason})` : ''}`);
}

function doDrafts() {
  const drafts = listDrafts();
  if (!drafts.length) {
    console.log('no drafts waiting for review.');
    return;
  }
  for (const d of drafts) {
    console.log(`${d.id}  ${d.occurrences || '?'}x  ${d.symptom}`);
  }
}

async function main() {
  switch (cmd) {
    case 'scan':
      await doScan();
      break;
    case 'replay':
      await doReplay();
      break;
    case 'draft':
      doDraft();
      break;
    case 'approve':
      doApprove();
      break;
    case 'reject':
      doReject();
      break;
    case 'drafts':
      doDrafts();
      break;
    case 'list':
      doList();
      break;
    case 'check':
      doCheck();
      break;
    case 'report':
      doReport();
      break;
    case 'promote':
      doPromote();
      break;
    case 'mcp':
      await import('./mcp.js');
      break;
    case 'hook':
      await import('./hook.js');
      break;
    case 'doctor': {
      const checks = doctor();
      const json = has('json');
      if (json) {
        console.log(JSON.stringify(checks, null, 2));
      } else {
        for (const c of checks) {
          console.log(`${c.ok ? 'OK  ' : 'FAIL'} ${c.name.padEnd(18)} ${c.detail || ''}`);
          if (!c.ok && c.hint) console.log(`     → ${c.hint}`);
        }
        const bad = checks.filter((c) => !c.ok).length;
        console.log(bad ? `\n${bad} check(s) need attention.` : '\nall checks passed.');
      }
      if (checks.some((c) => !c.ok)) process.exitCode = 1;
      break;
    }
    case 'verify': {
      const problems = verify();
      if (has('json')) {
        console.log(JSON.stringify(problems, null, 2));
      } else if (!problems.length) {
        console.log('no evidence problems found.');
      } else {
        for (const p of problems) console.log(`${p.level === 'error' ? 'ERROR' : 'WARN '} ${p.where.padEnd(24)} ${p.msg}`);
        const errs = problems.filter((p) => p.level === 'error').length;
        console.log(`\n${errs} error(s) / ${problems.length - errs} warning(s)`);
      }
      if (problems.some((p) => p.level === 'error')) process.exitCode = 1;
      break;
    }
    case 'bench': {
      const runs = Number(flag('n', 15));
      const r = hookLatency(runs);
      console.log(`hook end-to-end p50 ${r.p50}ms / p95 ${r.p95}ms (${r.runs} runs)`);
      console.log(`  node cold start ~${r.bootP50}ms, trapkit overhead ~${(r.p50 - r.bootP50).toFixed(1)}ms`);
      break;
    }
    case 'install': {
      const dryRun = has('dry-run');
      const r = installHooks({ dryRun });
      if (r.dryRun) {
        console.log(`[dry-run] would write ${r.file}\n${r.preview}`);
        break;
      }
      console.log(`wrote ${r.file}`);
      for (const a of r.added) console.log(`  + ${a}`);
      if (r.backup) console.log(`backup of the original: ${r.backup}`);
      console.log('takes effect in a new Claude Code session; trapkit uninstall removes it completely.');
      break;
    }
    case 'uninstall': {
      const r = uninstallHooks();
      console.log(
        r.removed
          ? `removed ${r.removed} trapkit hook(s) from ${r.file}.`
          : `no trapkit hooks in ${r.file}, nothing to clean up.`,
      );
      break;
    }
    default:
      console.log(`trapkit — a library of dead ends for coding agents

  node src/cli.js scan    [--dir <transcript-dir> | --pod <events.jsonl>] [--out candidates.json] [--min 2] [--json]
  node src/cli.js replay  [--dir <transcript-dir> | --pod <events.jsonl>]   # coverage over past errors
  node src/cli.js draft   [--from candidates.json] [--min-conf 0.6] [--limit 10]
  node src/cli.js approve <draft-id> --exit "what actually works" [--scope repo]
  node src/cli.js reject  <draft-id> --reason "why this is not a dead end"  |  reject --all
  node src/cli.js drafts
  node src/cli.js list
  node src/cli.js check   --error "..." [--file src/x.ts] [--symbol foo] [--command "..."]
  node src/cli.js report  <trap-id> --outcome hit|wrong|miss
  node src/cli.js promote --from candidates.json --index 0 --exit "what actually works" [--symbol x] [--ecosystem "typescript@5"]
  node src/cli.js mcp     # run as an MCP stdio server
  node src/cli.js hook    --event post|pre   # run as an agent hook (reads stdin)
  node src/cli.js install [--dry-run]        # write hooks into ~/.claude/settings.json
  node src/cli.js uninstall                  # remove only the hooks it wrote
  node src/cli.js doctor  [--json]           # is the install working
  node src/cli.js verify  [--json]           # is the evidence still traceable
  node src/cli.js bench   [--n 15]           # hook cold-start latency`);
  }
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
