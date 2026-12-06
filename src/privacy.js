// Forge personal data reporting, run weekly: report the Atlassian accounts Dotto stores, then erase closed ones and re-read changed names.
// API: https://developer.atlassian.com/platform/forge/runtime-reference/privacy-api/ · rules: https://developer.atlassian.com/platform/forge/user-privacy-guidelines/
import api, { privacy, route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { REPOS, SETTINGS, queryAll } from './index.js';

export const FORMER_USER = 'Former user'; // what Jira itself shows for a closed account

// The fields that hold a person in each kind of record. `storedAt` is when the name was read; `refreshedAt` when it was re-read.
const ACK = { name: 'by', id: 'byId', storedAt: 'at', refreshedAt: 'byRefreshedAt' };
const SETTINGS_SAVER = { name: 'savedBy', id: 'savedById', storedAt: 'savedAt', refreshedAt: 'savedByRefreshedAt' };
const REPO_CREATOR = { name: 'createdBy', id: 'createdById', storedAt: 'createdAt', refreshedAt: 'createdByRefreshedAt' };

// One account per person, with the earliest time any of their records was read: Atlassian answers with changes since then.
export function accountsToReport(records) {
  const earliestReadOfAccount = new Map();
  for (const [record, fields] of records) {
    const accountId = record?.[fields.id];
    const readAt = record?.[fields.refreshedAt] ?? record?.[fields.storedAt];
    if (!accountId || !readAt) continue; // settings and repos saved before ids were kept name nobody reportable
    if (!(earliestReadOfAccount.get(accountId) <= readAt)) earliestReadOfAccount.set(accountId, readAt);
  }
  return [...earliestReadOfAccount].map(([accountId, updatedAt]) => ({ accountId, updatedAt }));
}

// Closed: the name and id go, the record stays, so an acknowledgement still counts. Updated: the new name, once Jira gives it.
function withAccountChange(record, fields, statusOfAccount, freshNameOfAccount, now) {
  const accountId = record?.[fields.id];
  const status = statusOfAccount.get(accountId);
  if (status === 'closed') {
    const { [fields.id]: _id, [fields.refreshedAt]: _refreshedAt, ...rest } = record;
    return { ...rest, [fields.name]: FORMER_USER };
  }
  const freshName = freshNameOfAccount.get(accountId);
  if (status === 'updated' && freshName) return { ...record, [fields.name]: freshName, [fields.refreshedAt]: now };
  return record;
}

// Undefined when Jira doesn't answer: the account is then reported again next week with its old time.
async function displayNameOf(accountId) {
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/user?accountId=${accountId}`);
    return res.ok ? (await res.json()).displayName : undefined;
  } catch { return undefined; }
}

export async function reportAccounts() {
  const [acks, settings, repos] = await Promise.all([queryAll('ack:'), kvs.get(SETTINGS), kvs.get(REPOS).then((r) => r ?? [])]);
  const records = [...acks.map(({ value }) => [value, ACK]), [settings, SETTINGS_SAVER], ...repos.map((r) => [r, REPO_CREATOR])];
  const updates = await privacy.reportPersonalData(accountsToReport(records));
  if (!updates.length) return;

  const statusOfAccount = new Map(updates.map((u) => [u.accountId, u.status]));
  const updatedAccountIds = updates.filter((u) => u.status === 'updated').map((u) => u.accountId);
  const freshNameOfAccount = new Map(await Promise.all(updatedAccountIds.map(async (id) => [id, await displayNameOf(id)])));
  const now = new Date().toISOString();
  const changed = (record, fields) => withAccountChange(record, fields, statusOfAccount, freshNameOfAccount, now);

  await Promise.all(acks.map(({ key, value }) => { const next = changed(value, ACK); return next === value ? null : kvs.set(key, next); }));
  const nextSettings = changed(settings, SETTINGS_SAVER);
  if (nextSettings !== settings) await kvs.set(SETTINGS, nextSettings);
  const nextRepos = repos.map((r) => changed(r, REPO_CREATOR));
  if (nextRepos.some((r, i) => r !== repos[i])) await kvs.set(REPOS, nextRepos);
}
