// Email checker: catches addresses that would bounce, before anything is sent.
//  1. the address itself: typos ("infol@"), provider typos ("gmial.com"), throwaway services
//  2. the mail server: listed AND still existing (a closed Microsoft 365 / Google account leaves a dead one)
//  3. new emails only: the address is still published on their website (re-read when last seen 30+ days ago)
// It runs right before every new email and follow-up, during research, and over all ready leads in the background.
import { q, nowIso, logActivity } from '../db/index.js';
import { getNum, getSetting, setSetting } from '../lib/settings.js';
import { mailServer, networkOk, domainState } from '../lib/dns.js';
import { addressIssue } from '../lib/emailQuality.js';
import { confirmEmailOnPage } from '../lib/siteScan.js';
import { emailDomain } from '../lib/normalize.js';
import { getCompany, reevaluate } from './companies.js';

const DAY = 86400_000;
const minutesFromNow = (m) => new Date(Date.now() + m * 60000).toISOString();

function patch(id, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  q.run(`UPDATE companies SET ${keys.map((k) => `${k} = :${k}`).join(', ')}, updated_at = :__now WHERE id = :__id`, { ...fields, __now: nowIso(), __id: id });
}

/** Save what the mail server check found on the company (unknown = nothing changes). */
function saveMailServer(c, ms) {
  if (ms.ok === null) return;
  patch(c.id, { mx_valid: ms.ok ? 1 : 0, mx_state: ms.state, mx_provider: ms.provider, mx_checked_at: nowIso() });
}

/**
 * Is the address still published on their website? 'fresh' (seen recently or confirmed by you), 'confirmed'
 * (seen again just now), 'gone' (the page loads but the address is not on it), 'site_gone' (the website's
 * domain no longer exists), 'unreachable' (the page did not load), 'no_source' (not from their website).
 */
export async function stillPublished(c, { maxAgeDays }) {
  if (c.email_manual_confirmed) return 'fresh';
  if (c.email_evidence_type !== 'official_website' || !c.email_source_url) return 'no_source';
  const age = c.email_checked_at ? Date.now() - new Date(c.email_checked_at).getTime() : Infinity;
  if (c.email_source_confirmed === 1 && age <= maxAgeDays * DAY) return 'fresh';
  let r;
  try { r = await confirmEmailOnPage(c.contact_email, c.email_source_url); } catch { r = { confirmed: null }; }
  if (r.confirmed === true) { patch(c.id, { email_source_confirmed: 1, email_checked_at: nowIso() }); return 'confirmed'; }
  if (r.confirmed === false) {
    // Research looks at their site again soon and picks the address they publish now.
    patch(c.id, { email_source_confirmed: 0, email_checked_at: nowIso(), next_screen_at: nowIso() });
    return 'gone';
  }
  if ((await domainState(c.website || c.domain)) === 'nxdomain') { patch(c.id, { site_status: 'offline' }); return 'site_gone'; }
  return 'unreachable';
}

/**
 * Right before sending. Returns { ok: true } or { ok: false, action: 'cancel' | 'hold', reason, minutes }.
 * cancel — the address will not work: the email is cancelled and the lead re-checked (research may find another);
 * hold   — try again later (DNS hiccup, or careful mode wants a stronger check than this lead has).
 * careful: the bounce guard's careful mode — new emails only to addresses confirmed on their own website today.
 */
export async function preSendCheck(m, { careful = false } = {}) {
  if (m.kind === 'reply') return { ok: true }; // they wrote to us: their address works
  const c = getCompany(m.company_id);
  if (!c) return { ok: true }; // the eligibility check reports a deleted company
  const issue = addressIssue(m.to_email, c.domain);
  if (issue) return { ok: false, action: 'cancel', reason: `Email check: ${issue.reason}`, check: issue.kind };

  const ms = await mailServer(emailDomain(m.to_email), { fresh: true });
  if (ms.ok === null) {
    if (!(await networkOk())) return { ok: false, action: 'hold', minutes: 10, reason: 'Email check: DNS is not answering from this computer right now (internet down?); trying again in 10 minutes', check: 'network' };
    const fails = (m.check_fails || 0) + 1;
    q.run('UPDATE messages SET check_fails = :n WHERE id = :id', { n: fails, id: m.id });
    if (fails < 3) return { ok: false, action: 'hold', minutes: 60, reason: `Email check: their mail server could not be looked up (try ${fails} of 3); trying again in an hour`, check: 'mx_unknown' };
    return { ok: false, action: 'cancel', reason: 'Email check: their mail server could not be looked up 3 times in a row', check: 'mx_unknown' };
  }
  if (m.to_email === c.contact_email) saveMailServer(c, ms);
  if (!ms.ok) return { ok: false, action: 'cancel', reason: `Email check: ${ms.detail}`, check: ms.state };

  if (m.kind === 'intro') {
    const web = await stillPublished(getCompany(c.id), { maxAgeDays: careful ? 1 : Math.max(1, getNum('email_presend_recheck_days') || 30) });
    if (web === 'gone') return { ok: false, action: 'cancel', reason: 'Email check: the address is no longer on their website', check: 'not_published' };
    if (web === 'site_gone') return { ok: false, action: 'cancel', reason: 'Email check: their website domain no longer exists', check: 'site_gone' };
    if (careful && !['fresh', 'confirmed'].includes(web)) {
      const why = web === 'no_source' ? 'this address is not from their own website' : 'their website did not load to confirm the address';
      return { ok: false, action: 'hold', minutes: 24 * 60, reason: `Careful mode: new emails go only to addresses confirmed on their own website today, and ${why}. It is tried again tomorrow.`, check: 'careful' };
    }
  }
  if (m.check_fails) q.run('UPDATE messages SET check_fails = 0 WHERE id = :id', { id: m.id });
  return { ok: true, provider: ms.provider };
}

/** Act on a failed pre-send check: cancel (and re-check the lead) or hold the email until later. */
export function applyCheck(m, r, actor) {
  if (r.action === 'hold') {
    q.run('UPDATE messages SET send_after = :t, status_reason = :r WHERE id = :id', { t: minutesFromNow(r.minutes), r: r.reason, id: m.id });
    return;
  }
  q.run("UPDATE messages SET status = 'cancelled', status_reason = :r WHERE id = :id", { r: r.reason, id: m.id });
  // A new email: the lead goes back to research (another published address may work). A follow-up: its
  // first email was delivered, but the address no longer works now, so nothing more is sent there.
  if (m.kind === 'intro') {
    // DNS kept failing for their domain: research looks again in a few hours instead of a new email right away.
    if (r.check === 'mx_unknown') patch(m.company_id, { mx_valid: null, mx_state: 'unknown', next_screen_at: minutesFromNow(6 * 60) });
    reevaluate(m.company_id, 'email_check');
  }
  logActivity(m.company_id, 'email_check', { messageId: m.id, kind: m.kind, to: m.to_email, check: r.check, reason: r.reason }, actor);
}

// ---------------------------------------------------------------- background check of every ready lead
/**
 * Check every READY lead's address and mail server (and drop queued emails that would bounce).
 * Mail servers are looked up once per domain, a few at a time.
 */
export async function recheckLeads({ onProgress, statuses = ['READY'] } = {}) {
  const rows = q.all(`SELECT id, contact_email, domain, mx_valid, mx_state FROM companies WHERE status IN (${statuses.map((s) => `'${s}'`).join(',')})
    AND contact_email LIKE '%@%' ORDER BY id`);
  const out = { checked: rows.length, domains: 0, ok: 0, dead: 0, typos: 0, unknown: 0, held: 0, cancelled: 0, states: {} };
  const domains = [...new Set(rows.map((r) => emailDomain(r.contact_email)).filter(Boolean))];
  out.domains = domains.length;
  const results = new Map();
  if (!(await networkOk())) throw new Error('DNS is not answering from this computer right now — try again when the internet is back');
  const step = 12;
  for (let i = 0; i < domains.length; i += step) {
    const chunk = domains.slice(i, i + step);
    const rs = await Promise.all(chunk.map((d) => mailServer(d, { fresh: true }).catch(() => ({ ok: null, state: 'unknown' }))));
    chunk.forEach((d, j) => results.set(d, rs[j]));
    onProgress?.(Math.min(i + step, domains.length), domains.length, `Checking mail servers: ${Math.min(i + step, domains.length)} of ${domains.length} domains`);
  }
  const now = nowIso();
  for (const r of rows) {
    const ms = results.get(emailDomain(r.contact_email)) || { ok: null, state: 'unknown' };
    const issue = addressIssue(r.contact_email, r.domain);
    out.states[ms.state] = (out.states[ms.state] || 0) + 1;
    if (ms.ok === null) out.unknown++;
    else {
      q.run('UPDATE companies SET mx_valid = :v, mx_state = :s, mx_provider = :p, mx_checked_at = :now WHERE id = :id', { v: ms.ok ? 1 : 0, s: ms.state, p: ms.provider, now, id: r.id });
      if (ms.ok) out.ok++; else out.dead++;
    }
    if (issue) out.typos++;
    if (ms.ok === false || issue) {
      const after = reevaluate(r.id, 'email_check');
      if (after.status !== 'READY') out.held++;
      const reason = `Email check: ${issue ? issue.reason : ms.detail}`;
      const n = Number(q.run("UPDATE messages SET status = 'cancelled', status_reason = :r WHERE company_id = :id AND kind = 'intro' AND status IN ('draft','approved')", { r: reason, id: r.id }).changes);
      out.cancelled += n;
      logActivity(r.id, 'email_check', { to: r.contact_email, check: issue ? issue.kind : ms.state, reason, cancelled: n }, 'automation');
    }
  }
  out.summary = `${out.checked} ready lead(s) checked (${out.domains} email domains): ${out.dead} with a mail server that cannot receive email, ${out.typos} with a typo in the address${out.unknown ? `, ${out.unknown} could not be checked right now` : ''}. ${out.held} moved back to research${out.cancelled ? `, ${out.cancelled} queued email(s) cancelled` : ''}.`;
  setSetting('mailcheck_last_run', JSON.stringify({ at: now, ...out }));
  logActivity(null, 'email_check_run', out, 'automation');
  return out;
}

/** Last background run, and what the checker caught in the last 7 days. */
export function checkerStatus() {
  let last = null;
  try { last = JSON.parse(getSetting('mailcheck_last_run') || 'null'); } catch { /* none */ }
  const since = new Date(Date.now() - 7 * DAY).toISOString().replace('T', ' ').slice(0, 19);
  const caught = q.get("SELECT COUNT(*) AS n FROM activity WHERE action = 'email_check' AND created_at >= :since", { since }).n;
  const held = q.get("SELECT COUNT(*) AS n FROM messages WHERE status = 'approved' AND kind IN ('intro','follow_up') AND send_after > :now", { now: nowIso() }).n;
  return { last, caught, held };
}
