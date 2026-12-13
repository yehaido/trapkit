// One renderer for both injection paths (hook and MCP). The two used to be copies and
// had already drifted: the hook dropped score reasons and evidence, the MCP server kept
// them. Wording changes must land in one place.
export function formatHit(hit, opts = {}) {
  const t = hit.trap;
  const reasons = Array.isArray(hit.reasons) && hit.reasons.length ? ` · ${hit.reasons.join(', ')}` : '';
  const lines = [
    `[trapkit] this dead end was hit before (${t.id} · score ${hit.score.toFixed(2)}${reasons})`,
    `symptom: ${t.symptom}`,
  ];
  if (Array.isArray(t.wrong_paths) && t.wrong_paths.length) {
    lines.push('do not:');
    const paths = opts.allWrongPaths ? t.wrong_paths : t.wrong_paths.slice(0, 2);
    for (const p of paths) lines.push(`  - ${p}`);
  }
  lines.push(`instead: ${t.correct_exit}`);
  const ev = t.evidence || {};
  if (opts.evidence && (ev.commit || ev.transcript)) {
    lines.push(`evidence: ${[ev.commit, ev.transcript].filter(Boolean).join(' ')}`);
  }
  if (opts.reportHint) {
    // The MCP tool is not available in hook-only installs, so the CLI equivalent is named
    // as well; printing "call trap_report" alone sent agents looking for a missing tool.
    lines.push('(if this does not apply: trap_report outcome=wrong, or `trapkit report <id> --outcome wrong`)');
  }
  return lines.join('\n').slice(0, opts.max ?? 900);
}
