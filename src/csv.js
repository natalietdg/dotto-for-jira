// The record an auditor reads, shared by the app and the panel's demo: one row per break, acknowledged or not.
// ;-locale Excel starts a new cell after ";", so a formula character there is escaped too.
const cell = (v) => { const s = String(v ?? ''); const safe = (/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/;(\s*)(?=[=+\-@])/g, ";$1'"); return /[",;\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe; }; // Excel runs = + - @ as a formula
export const CSV_HEAD = ['issue', 'repo', 'pr', 'commit', 'break', 'could affect', 'acknowledged by', 'account id', 'acknowledged at', 'acknowledged at commit', 'acknowledged on', 'reason', 'reported at', 'mode at run', 'in latest run', 'acknowledgement counts', 'agent named in commit trailers'];
// Self-reported: no trailer is "none declared", never "human"; a run whose Action didn't read trailers is "not checked".
const agentsCell = (r) => (r.agents?.length ? r.agents.join(', ') : r.trailersRead ? 'none declared' : 'not checked');
const MODE_WORD = { block: 'Block', warn: 'Warn' }; // blank: a run recorded before Dotto kept its mode
export function evidenceCsv(rows) {
  return [CSV_HEAD, ...rows.map((r) => [r.issueKey, r.repo, r.pr ?? '', r.sha ?? '', r.label, (r.affects ?? []).join('; '), r.acknowledged?.inRepo ? 'in the repo' : r.acknowledged?.by ?? '', r.acknowledged?.byId ?? '', r.acknowledged?.at ?? '', r.acknowledged?.sha ?? '', r.acknowledged?.on ?? r.acknowledged?.issueKey ?? '', r.acknowledged?.reason ?? '', r.reportedAt ?? '', MODE_WORD[r.mode] ?? '', r.current === false ? 'no' : 'yes', r.counts ?? '', agentsCell(r)])].map((r) => r.map(cell).join(',')).join('\r\n');
}
