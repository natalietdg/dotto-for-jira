// The record an auditor reads, shared by the app and the panel's demo: one row per break, acknowledged or not.
// ;-locale Excel starts a new cell after ";", so a formula character there is escaped too.
const cell = (v) => { const s = String(v ?? ''); const safe = (/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/;(?=[=+\-@])/g, ";'"); return /[",;\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe; }; // Excel runs = + - @ as a formula
export const CSV_HEAD = ['issue', 'repo', 'pr', 'commit', 'break', 'could affect', 'acknowledged by', 'account id', 'acknowledged at', 'acknowledged at commit', 'acknowledged on', 'reason', 'reported at', 'in latest run', 'agent named in commit trailers'];
// Self-reported: no trailer is "none declared", never "human".
const agentsCell = (agents) => (agents?.length ? agents.join('; ') : 'none declared');
export function evidenceCsv(rows) {
  return [CSV_HEAD, ...rows.map((r) => [r.issueKey, r.repo, r.pr ?? '', r.sha ?? '', r.label, (r.affects ?? []).join('; '), r.acknowledged?.inRepo ? 'in the repo' : r.acknowledged?.by ?? '', r.acknowledged?.byId ?? '', r.acknowledged?.at ?? '', r.acknowledged?.sha ?? '', r.acknowledged?.on ?? r.acknowledged?.issueKey ?? '', r.acknowledged?.reason ?? '', r.reportedAt ?? '', r.current === false ? 'no' : 'yes', agentsCell(r.agents)])].map((r) => r.map(cell).join(',')).join('\r\n');
}
