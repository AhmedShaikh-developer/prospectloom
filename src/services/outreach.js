// Phase 9: outreach handoff. Drafts -> human approval -> scheduled send with
// pre-send eligibility re-check, daily quota and spacing. Research never sends.
import crypto from 'node:crypto';
import { q, nowIso, today, logActivity } from '../db/index.js';
import { getSetting, getNum, getBool, setSetting } from '../lib/settings.js';
import { getCompany, reevaluate, complianceStatus } from './companies.js';
import { runDedup } from './suppression.js';
import { sendMail, isMailboxError, recordMailError, clearMailError, mailPause, friendlyMailError, reconnect } from '../integrations/mailer.js';
import { appendToSent } from '../integrations/imap.js';
import { emailDomain } from '../lib/normalize.js';
import { config } from '../config.js';
import { STATUS } from '../lib/constants.js';
import { angleFor } from '../lib/angles.js';
import { suggestions } from '../lib/personalization.js';
import * as ai from '../integrations/ai.js';
import { offerKey } from '../lib/offers.js';
import { platformOf } from './performance.js';
import { scanWebsite } from '../lib/siteScan.js';
import { auditSite, auditNoWebsite } from '../lib/audit.js';
import { saveAudit } from './verification.js';
import { isNoWebsiteDomain } from '../integrations/osm.js';
import { preSendCheck, applyCheck } from './mailcheck.js';

export function render(template, vars) {
  return String(template).replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (_, k) => (vars[k] ?? '').toString());
}

/**
 * Does this person's name fit the email address? (rosa@ → Rosa Patel, dwhitfield@ → Dana Whitfield.)
 * Lead lists sometimes pair one person's name with a colleague's address — never greet the wrong person.
 */
export function nameFitsEmail(name, email) {
  const local = String(email || '').split('@')[0].toLowerCase().replace(/[^a-z]/g, '');
  const parts = String(name || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z\s]/g, '').split(/\s+/).filter(Boolean);
  if (!local || !parts.length) return false;
  const first = parts[0]; const last = parts[parts.length - 1];
  if (first.length >= 3 && local.includes(first)) return true;
  if (parts.length > 1 && last.length >= 3 && local.includes(last)) return true;
  return parts.length > 1 && [first[0] + last, first + last[0], last + first[0]].includes(local);
}

function firstName(c) {
  const n = String(c.dm_name || '').trim().split(/\s+/)[0];
  // Only address the person by name when the recipient IS that person.
  return c.email_contact_type === 'decision_maker' && n && nameFitsEmail(c.dm_name, c.contact_email) ? n : 'there';
}

/**
 * Signature + compliance footer added under every email (the body already ends with the first name):
 *   Founder, Northwind Studio
 *   northwindstudio.example
 *
 *   <postal address>
 *   <opt-out line>
 */
/** Their message, quoted under our answer the way mail apps do. */
export function quoteOf(replyId) {
  const r = replyId && q.get('SELECT from_email, snippet, received_at FROM replies WHERE id = :id', { id: replyId });
  if (!r?.snippet) return '';
  const when = new Date(r.received_at).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: getSetting('send_timezone') || undefined });
  return `\n\nOn ${when}, ${r.from_email} wrote:\n${r.snippet.split('\n').map((l) => `> ${l}`).join('\n')}`;
}

/** Just the signature (title, company, website): used under answers to people who wrote back. */
export function signature() {
  const site = String(getSetting('sender_website') || '').trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '');
  return [[getSetting('sender_title'), getSetting('sender_company')].filter(Boolean).join(', '), site].filter(Boolean).join('\n');
}

export function footer(token) {
  const site = String(getSetting('sender_website') || '').trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '');
  const signature = [
    [getSetting('sender_title'), getSetting('sender_company')].filter(Boolean).join(', '),
    site,
  ].filter(Boolean);
  const legal = [getSetting('sender_postal_address'), getSetting('unsubscribe_text')].filter(Boolean);
  if (config.publicBaseUrl && token) legal.push(`Unsubscribe: ${config.publicBaseUrl.replace(/\/$/, '')}/u/${token}`);
  return [signature.join('\n'), legal.join('\n')].filter(Boolean).join('\n\n');
}

export function buildIntro(c) {
  const offer = offerKey(c.offer);
  const vars = {
    first_name: firstName(c),
    company: c.name,
    personalization: c.personalization || '',
    offer_pitch: getSetting(`offer_${offer}_pitch`),
    offer_name: getSetting(`offer_${offer}_name`),
    sender_name: getSetting('sender_name'),
    sender_company: getSetting('sender_company'),
    dm_title: c.dm_title || '',
    angle: angleFor(c),
  };
  return {
    subject: render(getSetting(`template_${offer}_subject`), vars).trim(),
    body: render(getSetting(`template_${offer}_body`), vars).trim(),
  };
}

/** Replies written by a person (out-of-office, bounces and unrelated mail are not). */
export const REAL_REPLY = "('positive','neutral','negative','opt_out')";

/** Full pre-send eligibility re-check (Phase 9 step 2). */
export function checkEligibility(message) {
  const reasons = [];
  const c0 = getCompany(message.company_id);
  if (!c0) return { ok: false, reasons: ['Company deleted'] };
  runDedup(c0);
  const c = reevaluate(c0.id, 'pre-send');
  const ev = c.evaluation;
  if (message.kind === 'reply') {
    if ([STATUS.DO_NOT_CONTACT, STATUS.BOUNCED].includes(c.status)) reasons.push(`Company status is ${c.status}`);
  } else if (message.kind === 'intro') {
    if (c.status !== STATUS.READY) reasons.push(`Company status is ${c.status}: ${c.status_reason}`);
    const prior = q.get("SELECT id FROM messages WHERE company_id = :cid AND kind = 'intro' AND status IN ('sent','bounced') AND id != :id", { cid: c.id, id: message.id });
    if (prior) reasons.push('An intro was already sent to this company');
  } else {
    if (![STATUS.SENT, STATUS.FOLLOW_UP].includes(c.status)) reasons.push(`Follow-up not allowed in status ${c.status}`);
    const reply = q.get(`SELECT id FROM replies WHERE company_id = :cid AND classification IN ${REAL_REPLY}`, { cid: c.id });
    if (reply) reasons.push('Company already replied — handle the conversation manually');
    const hard = (ev.conflicts || []).filter((x) => ['opt_out', 'complaint', 'bounce', 'do_not_contact'].includes(x.type));
    if (hard.length) reasons.push(hard.map((x) => x.detail).join('; '));
  }
  if (message.to_email !== c.contact_email && message.kind === 'intro') reasons.push('Recipient differs from the verified contact email');
  if (message.kind === 'reply' && q.get("SELECT 1 FROM replies WHERE company_id = :cid AND classification = 'opt_out'", { cid: c.id })) reasons.push('They asked not to be contacted');
  const supp = q.get("SELECT reason FROM suppressions WHERE (kind='email' AND value=:e) OR (kind='domain' AND value=:d)", { e: message.to_email, d: emailDomain(message.to_email) });
  if (supp) reasons.push(`Recipient suppressed (${supp.reason})`);
  const comp = complianceStatus();
  if (!comp.ok) reasons.push(`Compliance settings missing: ${comp.missing.join(', ')}`);
  return { ok: reasons.length === 0, reasons, company: c };
}

/** Create intro drafts for the top-N READY companies (does not send). */
export function generateDrafts({ limit, companyIds, segment } = {}) {
  const n = limit ?? quotaStatus().limit;
  const only = (companyIds || []).map(Number).filter(Boolean);
  const rows = q.all(`
    SELECT c.* FROM companies c
    WHERE c.status = 'READY'
      ${only.length ? `AND c.id IN (${only.join(',')})` : ''}
      ${SEG_SQL[segment] ? `AND ${SEG_SQL[segment]}` : ''}
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.company_id = c.id AND m.kind = 'intro' AND m.status IN ('draft','approved','blocked','sent','bounced'))
    ORDER BY c.fit_score DESC, COALESCE(c.gap_score, 0) DESC, c.ready_at ASC LIMIT :n`, { n: only.length ? only.length : n });
  const created = [];
  for (const c of rows) {
    const { subject, body } = buildIntro(c);
    const token = crypto.randomBytes(12).toString('hex');
    const res = q.run(`INSERT INTO messages (company_id, kind, to_email, subject, body, unsubscribe_token, writer) VALUES (:cid, 'intro', :to, :subject, :body, :token, 'template')`, {
      cid: c.id, to: c.contact_email, subject, body, token,
    });
    created.push(Number(res.lastInsertRowid));
    logActivity(c.id, 'draft_created', { messageId: Number(res.lastInsertRowid) }, 'system');
  }
  return { created: created.length, ids: created };
}

/** Follow-up drafts for sent intros without reply after N days (same thread). */
export function generateFollowups() {
  if (!getBool('followup_enabled')) return { created: 0, ids: [] };
  const days = getNum('followup_after_days');
  const max = getNum('max_followups');
  const rows = q.all(`
    SELECT m.*, c.status AS cstatus FROM messages m JOIN companies c ON c.id = m.company_id
    WHERE m.kind = 'intro' AND m.status = 'sent' AND c.status IN ('SENT','FOLLOW_UP')
      AND julianday('now') - julianday(m.sent_at) >= :days
      AND NOT EXISTS (SELECT 1 FROM replies r WHERE r.company_id = c.id AND r.classification IN ${REAL_REPLY})
      AND (c.followup_after IS NULL OR c.followup_after <= :now)
      AND (SELECT COUNT(*) FROM messages f WHERE f.company_id = c.id AND f.kind = 'follow_up' AND f.status NOT IN ('cancelled','blocked','failed')) < :max
      AND NOT EXISTS (SELECT 1 FROM messages f WHERE f.company_id = c.id AND f.kind = 'follow_up' AND f.status IN ('draft','approved'))
      AND NOT EXISTS (SELECT 1 FROM messages f WHERE f.company_id = c.id AND f.kind = 'follow_up' AND f.status = 'sent' AND julianday('now') - julianday(f.sent_at) < :days)`,
  { days, max, now: nowIso() });
  const ids = [];
  for (const m of rows) {
    const c = getCompany(m.company_id);
    const body = render(getSetting('template_followup_body'), { first_name: firstName(c), company: c.name, sender_name: getSetting('sender_name') });
    const res = q.run(`INSERT INTO messages (company_id, kind, to_email, subject, body, in_reply_to, unsubscribe_token, writer) VALUES (:cid, 'follow_up', :to, :subject, :body, :irt, :token, 'template')`, {
      cid: c.id, to: m.to_email, subject: m.subject.startsWith('Re:') ? m.subject : `Re: ${m.subject}`, body, irt: m.message_id, token: m.unsubscribe_token,
    });
    ids.push(Number(res.lastInsertRowid));
    if (c.status === STATUS.SENT) q.run("UPDATE companies SET status = 'FOLLOW_UP', status_reason = 'Follow-up drafted', updated_at = :now WHERE id = :id", { now: nowIso(), id: c.id });
  }
  return { created: ids.length, ids };
}

export function listMessages({ status, kind, limit = 300 } = {}) {
  const where = []; const p = { limit };
  if (status) { where.push(`m.status IN (${status.split(',').map((_, i) => ':s' + i).join(',')})`); status.split(',').forEach((s, i) => { p['s' + i] = s; }); }
  if (kind) { where.push('m.kind = :kind'); p.kind = kind; }
  return q.all(`SELECT m.*, c.name AS company_name, c.domain, c.fit_score, c.offer, c.lead_origin,
      (SELECT r.classification FROM replies r WHERE r.company_id = m.company_id AND r.classification IN ('positive','neutral','negative','opt_out') ORDER BY r.id DESC LIMIT 1) AS reply_class
    FROM messages m JOIN companies c ON c.id = m.company_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY m.id DESC LIMIT :limit`, p).map((m) => ({ ...m, platform: platformOf(m.lead_origin) }));
}

export function updateDraft(id, { subject, body, to_email }) {
  const m = q.get('SELECT * FROM messages WHERE id = :id', { id });
  if (!m) throw new Error('Message not found');
  if (!['draft', 'approved', 'blocked'].includes(m.status)) throw new Error(`Cannot edit a ${m.status} message`);
  if (to_email && to_email !== m.to_email) throw new Error('Recipient cannot be changed here; update the verified contact on the company');
  q.run("UPDATE messages SET subject = COALESCE(:subject, subject), body = COALESCE(:body, body), status = 'draft', approved_at = NULL, writer = 'human', ai_error = NULL WHERE id = :id", { subject, body, id });
  logActivity(m.company_id, 'draft_edited', { messageId: id });
}

export function approveMessages(ids) {
  const out = { approved: [], blocked: [] };
  for (const id of ids) {
    const m = q.get('SELECT * FROM messages WHERE id = :id', { id });
    if (!m || m.status !== 'draft') continue;
    const el = checkEligibility(m);
    if (!el.ok) {
      q.run("UPDATE messages SET status = 'blocked', status_reason = :r WHERE id = :id", { r: el.reasons.join('; '), id });
      out.blocked.push({ id, reasons: el.reasons });
      continue;
    }
    q.run("UPDATE messages SET status = 'approved', approved_at = :now, status_reason = NULL WHERE id = :id", { now: nowIso(), id });
    logActivity(m.company_id, 'message_approved', { messageId: id });
    out.approved.push(id);
  }
  return out;
}

export function cancelMessages(ids) {
  let n = 0;
  for (const id of ids) n += Number(q.run("UPDATE messages SET status = 'cancelled' WHERE id = :id AND status IN ('draft','approved','blocked')", { id }).changes);
  return n;
}

/**
 * Emails of one kind sent "today": new emails (intro) by default, or follow-ups. Each has its own daily
 * limit; answers to replies are never counted. "Today" is the recipients' day (send timezone), not the
 * server's — a US window can cross midnight in Pakistan.
 */
export function sentToday(d = new Date(), kind = 'intro') {
  return q.get("SELECT COUNT(*) AS n FROM messages WHERE status IN ('sent','bounced') AND kind = :kind AND sent_at >= :start", { kind, start: zonedDayStart(d).toISOString() }).n;
}

// ---------------------------------------------------------------- warm-up: the daily limit grows by itself
/**
 * Days 1..hold: the starting limit (daily_send_limit). After that +step every N days, up to the maximum.
 * Day 1 is the first day this app sent an email (or warmup_start_date). If more than 3% of the last
 * 7 days' emails bounced (20+ sent), the limit falls back to the starting level until that improves.
 */
export function warmupPlan(d = new Date()) {
  const plan = rampPlan(d);
  // The bounce guard's careful mode lowers today's limit (the ramp ahead stays as planned).
  if (zonedClock(d).key !== zonedClock().key) return plan;
  const g = bounceGuard();
  return g.careful && plan.limit > g.carefulDaily ? { ...plan, limit: g.carefulDaily, careful: true, plannedLimit: plan.limit } : plan;
}

function rampPlan(d) {
  const base = Math.max(1, getNum('daily_send_limit'));
  if (!getBool('warmup_enabled')) return { enabled: false, limit: base, base };
  const first = getSetting('warmup_start_date') || q.get("SELECT MIN(sent_at) AS t FROM messages WHERE status IN ('sent','bounced')").t;
  const firstAt = first ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(first) ? `${first}T12:00:00Z` : first) : null; // a plain date = that calendar day
  const day = firstAt ? Math.max(1, Math.round((zonedDayStart(d) - zonedDayStart(firstAt)) / 86400_000) + 1) : 1;
  const hold = Math.max(1, getNum('warmup_hold_days') || 14);
  const step = Math.max(0, getNum('warmup_step'));
  const every = Math.max(1, getNum('warmup_every_days') || 7);
  const max = Math.max(base, getNum('warmup_max') || base);
  const levelOn = (n) => (n <= hold ? base : Math.min(max, base + step * (1 + Math.floor((n - hold - 1) / every))));
  let limit = levelOn(day);
  let nextDay = null;
  if (limit < max && step > 0) { nextDay = day + 1; while (levelOn(nextDay) <= limit) nextDay++; }
  const g = bounceGuard();
  const braked = g.sent >= 20 && g.rate > 3 && limit > base;
  if (braked) limit = base;
  const nextDate = nextDay ? new Date(d.getTime() + (nextDay - day) * 86400_000).toISOString().slice(0, 10) : null;
  return { enabled: true, base, limit, day, hold, step, every, max, braked, started: !!first, nextLimit: nextDay ? levelOn(nextDay) : null, nextDate };
}

/** The daily limit for new emails (the warm-up sets it). Follow-ups and answers to replies are separate. */
export function quotaStatus(d = new Date()) {
  const limit = warmupPlan(d).limit;
  const sent = sentToday(d);
  return { limit, sent, remaining: Math.max(0, limit - sent) };
}

/** Follow-ups have their own daily limit (followup_daily_limit), on top of the new emails. */
export function followupQuota(d = new Date()) {
  const limit = Math.max(0, getNum('followup_daily_limit'));
  const sent = sentToday(d, 'follow_up');
  const waiting = q.get(`SELECT COUNT(*) AS n FROM messages m JOIN companies c ON c.id = m.company_id WHERE m.status = 'approved' AND m.kind = 'follow_up'
    AND (c.followup_after IS NULL OR c.followup_after <= :now) AND (m.send_after IS NULL OR m.send_after <= :now)`, { now: d.toISOString() }).n;
  return { limit, sent, remaining: Math.max(0, limit - sent), waiting };
}

// ---------------------------------------------------------------- B2B / B2C split of the daily limit
// B2C = offer C (local, consumer-facing businesses). B2B = offers A and B (and a lead without an offer).
export const SEGMENTS = ['b2b', 'b2c'];
const SEG_SQL = { b2b: "COALESCE(c.offer, '') != 'C'", b2c: "COALESCE(c.offer, '') = 'C'" };
const SEG_CASE = "CASE WHEN COALESCE(c.offer, '') = 'C' THEN 'b2c' ELSE 'b2b' END";
// Approved and not held back by the email checker (it holds an email after a DNS hiccup, or in careful mode).
const SENDABLE = '(m.send_after IS NULL OR m.send_after <= :now)';

/** B2C emails on day number `day` out of `limit` at `pct` percent. An uneven share alternates day by day
 *  (15 at 50% gives 7, 8, 7, 8 …), so over the weeks each side gets exactly its percentage. */
export function b2cShare(limit, pct, day) {
  const p = Math.round(Math.min(100, Math.max(0, Number(pct) || 0)));
  return Math.floor(((day + 1) * limit * p) / 100) - Math.floor((day * limit * p) / 100);
}
const dayNumber = (d) => Math.round(Date.parse(`${zonedClock(d).key}T00:00:00Z`) / 86400_000);

function countBySegment(where, params = {}) {
  const out = { b2b: 0, b2c: 0 };
  for (const r of q.all(`SELECT ${SEG_CASE} AS seg, COUNT(*) AS n FROM messages m LEFT JOIN companies c ON c.id = m.company_id WHERE ${where} GROUP BY seg`, params)) out[r.seg] = r.n;
  return out;
}

/** Something left to send on this side: a draft being written, or a ready lead without an email yet. */
function segmentHasLeads(seg) {
  return !!q.get(`SELECT 1 AS y FROM companies c WHERE (
      (c.status = 'READY' AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.company_id = c.id AND m.kind = 'intro' AND m.status IN ('draft','approved','blocked','sent','bounced')))
      OR EXISTS (SELECT 1 FROM messages m WHERE m.company_id = c.id AND m.kind = 'intro' AND m.status = 'draft' AND m.ai_attempts < ${MAX_AI_TRIES}))
    AND ${SEG_SQL[seg]} LIMIT 1`);
}

/**
 * How today's new emails are shared between B2B and B2C (Settings → Autopilot & schedule). Each side
 * gets its share of the daily limit (follow-ups have their own limit and are not shared). A side with
 * nothing left to send passes its room to the other, so the day still reaches the limit.
 */
export function segmentPlan(d = new Date()) {
  const limit = quotaStatus(d).limit;
  if (!getBool('segment_split_enabled')) return { enabled: false, limit };
  const pct = Math.round(Math.min(100, Math.max(0, getNum('segment_b2c_percent'))));
  const b2c = b2cShare(limit, pct, dayNumber(d));
  const sent = countBySegment("m.status IN ('sent','bounced') AND m.kind = 'intro' AND m.sent_at >= :start", { start: zonedDayStart(d).toISOString() });
  const approved = countBySegment(`m.status = 'approved' AND m.kind = 'intro' AND ${SENDABLE}`, { now: d.toISOString() });
  const out = { enabled: true, limit, pct, shifted: null };
  for (const s of SEGMENTS) {
    const quota = s === 'b2c' ? b2c : limit - b2c;
    out[s] = { quota, sent: sent[s], approved: approved[s], left: Math.max(0, quota - sent[s]) };
  }
  const empty = {};
  const isEmpty = (s) => (empty[s] ??= !out[s].approved && !segmentHasLeads(s));
  for (const [s, other] of [['b2b', 'b2c'], ['b2c', 'b2b']]) {
    if (out[s].left > 0 && isEmpty(s) && !isEmpty(other)) {
      out[other].quota += out[s].left; out[other].left += out[s].left;
      out[s].quota -= out[s].left; out[s].left = 0;
      out.shifted = s;
    }
  }
  return out;
}

/**
 * The next approved new email to send. With the split on it comes from the side furthest behind its
 * share today, so B2B and B2C take turns through the day; a side whose share is sent waits for tomorrow.
 */
export function nextToSend(d = new Date()) {
  // An email the email checker held back (send_after) waits its turn; the next one goes first.
  const pick = (where = '') => q.get(`SELECT m.id FROM messages m JOIN companies c ON c.id = m.company_id WHERE m.status = 'approved' AND m.kind = 'intro'
    AND (m.send_after IS NULL OR m.send_after <= :now) ${where} ORDER BY m.approved_at ASC, m.id ASC LIMIT 1`, { now: d.toISOString() })?.id ?? null;
  const sp = segmentPlan(d);
  if (!sp.enabled) return pick();
  const open = SEGMENTS.filter((s) => sp[s].left > 0).sort((a, b) => sp[a].sent / sp[a].quota - sp[b].sent / sp[b].quota);
  for (const s of open) {
    const id = pick(`AND ${SEG_SQL[s]}`);
    if (id) return id;
  }
  return null;
}

/** The next approved follow-up that is due (an out-of-office reply can push it back), oldest first. */
export function nextFollowup(d = new Date()) {
  return q.get(`SELECT m.id FROM messages m JOIN companies c ON c.id = m.company_id WHERE m.status = 'approved' AND m.kind = 'follow_up'
    AND (c.followup_after IS NULL OR c.followup_after <= :now) AND (m.send_after IS NULL OR m.send_after <= :now)
    ORDER BY m.approved_at ASC, m.id ASC LIMIT 1`, { now: d.toISOString() })?.id ?? null;
}

// ---------------------------------------------------------------- human-like send times
// Deterministic per day (seeded by date + limit + window), so a restart never reshuffles today's plan.
function seeded(key, i) {
  let h = 2166136261;
  for (const ch of `${key}#${i}`) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  return ((h >>> 0) % 10000) / 10000;
}
function rng(key) {
  let a = 0; for (const ch of key) a = (Math.imul(a ^ ch.charCodeAt(0), 2654435761) + 0x9e3779b9) | 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const hhmm = (min) => `${String(Math.floor(min / 60) % 24).padStart(2, '0')}:${String(Math.floor(min % 60)).padStart(2, '0')}`;

/**
 * Today's send times, spread across the window like a person working through a list:
 * mostly 2–8 minutes apart, sometimes 8–20, now and then 20–35, plus 1–3 longer breaks so the
 * day's emails stretch over the whole window (finishing in its last 5–15%).
 * With "spread" off, every email is due at the window start and only the min/max gap applies.
 */
export function sendSchedule(d = new Date()) {
  const { limit } = quotaStatus(d);
  const clock = zonedClock(d);
  const start = getNum('send_window_start') * 60;
  const end = Math.max(start + 60, getNum('send_window_end') * 60);
  const span = end - start;
  const lo = Math.max(1, getNum('min_minutes_between_sends') || 2);
  const hi = Math.max(lo + 2, getNum('max_minutes_between_sends') || 20);
  if (!getBool('send_spread')) return { spread: false, start, end, slots: Array.from({ length: limit }, () => start) };
  const r = rng(`${clock.key}|${limit}|${start}|${end}|${lo}|${hi}`);
  const between = (x, y) => x + r() * (y - x);
  const mid = lo + (hi - lo) * 0.35;
  const gaps = [];
  for (let i = 1; i < limit; i++) {
    const x = r();
    gaps.push(x < 0.55 ? between(lo, mid) : x < 0.88 ? between(mid, hi) : between(hi, hi * 1.75));
  }
  let first = between(0, Math.min(20, span * 0.08));
  const used = first + gaps.reduce((t, g) => t + g, 0);
  const target = span * between(0.85, 0.95);
  if (used < target && gaps.length) {
    // 2–4 breaks (coffee, a call, lunch — at most ~95 min each) take most of the spare time;
    // the remaining gaps stretch a little, so short bursts stay short.
    const spare = target - used;
    const k = Math.min(gaps.length, 2 + Math.floor(r() * 3));
    const idx = new Set(); while (idx.size < k) idx.add(Math.floor(r() * gaps.length));
    const w = [...idx].map(() => 0.6 + r()); const wsum = w.reduce((t, x) => t + x, 0);
    let given = 0;
    [...idx].forEach((gi, j) => { const add = Math.min(95, (spare * 0.7 * w[j]) / wsum); gaps[gi] += add; given += add; });
    const others = gaps.map((g, i) => (idx.has(i) ? 0 : g)); const osum = others.reduce((t, g) => t + g, 0);
    const rest = spare - given;
    if (osum > 0) gaps.forEach((g, i) => { if (!idx.has(i)) gaps[i] = g + (rest * g) / osum; });
    else [...idx].forEach((gi) => { gaps[gi] += rest / k; });
  } else if (used > span - 2) {
    // more emails than comfortably fit: compress evenly, keeping the shape of the gaps
    const f = (span - 2) / used; first *= f; for (let i = 0; i < gaps.length; i++) gaps[i] *= f;
  }
  const slots = [start + first];
  for (const g of gaps) slots.push(slots[slots.length - 1] + g);
  return { spread: true, start, end, slots };
}

/** Today's plan for the dashboard and the scheduler: every send time, how many are due, the next one. */
export function sendPlan(d = new Date()) {
  const { limit } = quotaStatus(d);
  const sch = sendSchedule(d);
  const clock = zonedClock(d);
  const now = clock.hour * 60 + clock.minute + clock.second / 60;
  const sent = sentToday(d);
  const due = sch.slots.filter((m) => m <= now).length;
  const nextIdx = Math.max(sent, due);
  const slots = sch.slots.map((m, i) => ({ i, atMin: Math.round(m * 10) / 10, at: hhmm(m), sent: i < sent }));
  return {
    limit, sent, due, spread: sch.spread, slots, windowStart: hhmm(sch.start), windowEnd: hhmm(sch.end),
    next: slots[nextIdx] ? slots[nextIdx].at : null, behind: Math.max(0, due - sent), nowMin: now, timezone: getSetting('send_timezone'),
    dayLabel: new Date(`${clock.key}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }),
  };
}

/** Minimum minutes between two sends: random between the min and max gap (stable per day). */
export function gapMinutes(k, d = new Date()) {
  const lo = Math.max(0, getNum('min_minutes_between_sends'));
  const hi = Math.max(lo, getNum('max_minutes_between_sends'));
  return lo + Math.round(seeded(zonedClock(d).key, `gap${k}`) * (hi - lo));
}

/** Catch-up spacing when the app was closed or the Mac slept: never a burst — a few minutes apart. */
function catchUpMinutes(k, d = new Date()) {
  const lo = Math.max(1, getNum('min_minutes_between_sends') || 2);
  return lo + Math.round(seeded(zonedClock(d).key, `catch${k}`) * 4);
}

function zonedParts(d = new Date(), tz = getSetting('send_timezone')) {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz || undefined, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(d).map((x) => [x.type, x.value]));
    return { y: +p.year, mo: +p.month, d: +p.day, day: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday), hour: +p.hour % 24, minute: +p.minute, second: +p.second };
  } catch { return { y: d.getFullYear(), mo: d.getMonth() + 1, d: d.getDate(), day: d.getDay(), hour: d.getHours(), minute: d.getMinutes(), second: d.getSeconds() }; }
}

/** Day of week (0=Sun) and hour in the configured send timezone (your recipients' time). */
export function zonedNow(d = new Date(), tz = getSetting('send_timezone')) {
  const z = zonedParts(d, tz);
  return { day: z.day, hour: z.hour };
}

/** Clock in the send timezone, plus the date key (YYYY-MM-DD) of the recipients' day. */
export function zonedClock(d = new Date(), tz = getSetting('send_timezone')) {
  const z = zonedParts(d, tz);
  return { ...z, key: `${z.y}-${String(z.mo).padStart(2, '0')}-${String(z.d).padStart(2, '0')}` };
}

/** The UTC instant at which the current day started in the send timezone. */
export function zonedDayStart(d = new Date(), tz = getSetting('send_timezone')) {
  const z = zonedParts(d, tz);
  const offset = Date.UTC(z.y, z.mo - 1, z.d, z.hour, z.minute, z.second) - Math.floor(d.getTime() / 1000) * 1000;
  return new Date(Date.UTC(z.y, z.mo - 1, z.d) - offset);
}

export function inSendWindow(d = new Date()) {
  const days = getSetting('send_days').split(',').map(Number);
  const { day, hour } = zonedNow(d);
  return days.includes(day) && hour >= getNum('send_window_start') && hour < getNum('send_window_end');
}

/**
 * Catch-up time after the window closes (send_catchup_minutes, default 120): emails that missed their
 * time today because the connection dropped or the app was closed still go out, a few minutes apart.
 * Returns the minute of the day (send timezone) the catch-up ends, or null when it is not catch-up time now.
 */
export function catchUpUntil(d = new Date()) {
  const grace = Math.max(0, getNum('send_catchup_minutes'));
  if (!grace) return null;
  const z = zonedClock(d);
  if (!getSetting('send_days').split(',').map(Number).includes(z.day)) return null;
  const end = getNum('send_window_end') * 60;
  const until = Math.min(24 * 60, end + grace);
  const now = z.hour * 60 + z.minute;
  return now >= end && now < until ? until : null;
}

/** Send one approved message (re-checking everything first). */
export async function sendOne(id, { actor = 'user' } = {}) {
  const m = q.get('SELECT * FROM messages WHERE id = :id', { id });
  if (!m) throw new Error('Message not found');
  if (m.status !== 'approved') throw new Error(`Only approved messages can be sent (status: ${m.status})`);
  const isReply = m.kind === 'reply';
  if (m.kind === 'follow_up') {
    const fq = followupQuota();
    if (fq.remaining <= 0) return { ok: false, reason: `Daily follow-up limit reached (${fq.limit})` };
  } else if (!isReply) {
    const quota = quotaStatus();
    if (quota.remaining <= 0) return { ok: false, reason: `Daily limit reached (${quota.limit})` };
  }
  const el = checkEligibility(m);
  if (!el.ok) {
    q.run("UPDATE messages SET status = 'blocked', status_reason = :r WHERE id = :id", { r: el.reasons.join('; '), id });
    logActivity(m.company_id, 'send_blocked', el.reasons, actor);
    return { ok: false, reason: el.reasons.join('; ') };
  }
  // Email checker: an address that would bounce is never sent (typo, dead mail server, gone from their site).
  // In careful mode the scheduler sends new emails only to addresses confirmed on their website today.
  if (!isReply) {
    const check = await preSendCheck(m, { careful: actor === 'scheduler' && m.kind === 'intro' && bounceGuard().careful });
    if (!check.ok) {
      applyCheck(m, check, actor);
      return { ok: false, reason: check.reason, checked: check.action, check: check.check };
    }
  }
  const from = `"${getSetting('sender_name')}" <${getSetting('sender_email')}>`;
  const text = isReply ? `${m.body}\n\n${signature()}${quoteOf(m.reply_ref)}` : `${m.body}\n\n${footer(m.unsubscribe_token)}`;
  const domain = (getSetting('sender_email').split('@')[1]) || 'localhost';
  const messageId = `<${crypto.randomUUID()}@${domain}>`;
  try {
    const info = await sendMail({
      from, to: m.to_email, subject: m.subject, text, messageId,
      inReplyTo: m.in_reply_to, references: m.refs || m.in_reply_to,
      listUnsubscribe: isReply ? undefined : `<mailto:${getSetting('sender_email')}?subject=unsubscribe>`,
    });
    if (info.rejected?.length) throw new Error(`Rejected by server: ${info.rejected.join(', ')}`);
    const now = nowIso();
    q.run("UPDATE messages SET status = 'sent', sent_at = :now, message_id = :mid WHERE id = :id", { now, mid: info.messageId, id });
    if (!isReply) {
      const newStatus = m.kind === 'intro' ? STATUS.SENT : STATUS.FOLLOW_UP;
      q.run('UPDATE companies SET status = :st, status_reason = :r, last_sent_date = :d, updated_at = :now WHERE id = :cid', {
        st: newStatus, r: m.kind === 'intro' ? 'Intro sent' : 'Follow-up sent', d: today(), now, cid: m.company_id,
      });
    }
    logActivity(m.company_id, 'message_sent', { messageId: id, to: m.to_email, kind: m.kind }, actor);
    clearMailError();
    appendToSent(info.raw).catch(() => {});
    return { ok: true, messageId: info.messageId };
  } catch (e) {
    if (isMailboxError(e)) {
      // Mailbox/connection problem — keep the email approved and pause sending for a while.
      recordMailError(e);
      const reason = friendlyMailError(e, 'SMTP');
      logActivity(m.company_id, 'send_deferred', reason, actor);
      return { ok: false, retry: true, reason: `Not sent yet — ${reason} The email stays approved and is retried automatically.` };
    }
    q.run("UPDATE messages SET status = 'failed', status_reason = :r WHERE id = :id", { r: e.message, id });
    logActivity(m.company_id, 'send_failed', e.message, actor);
    return { ok: false, reason: e.message };
  }
}

// ---------------------------------------------------------------- bounce guard (protects your domain)
const DAY_MS = 86400_000;
// Only real bounces count: the address or domain does not exist (hard), or their server refused us as spam
// (blocked). Temporary problems and forwarding failures after delivery do not. Older bounces have no type: hard.
const COUNTED = "m.status = 'bounced' AND COALESCE(m.bounce_type, 'hard') IN ('hard','blocked')";
const pct = (bad, sent) => (sent ? Math.round((bad / sent) * 1000) / 10 : 0);

/**
 * normal  — real bounces at or under the limit (bounce_guard_percent, 5%)
 * careful — over the limit: at most bounce_careful_daily (5) new emails a day, each only to an address
 *           confirmed on their own website that day, so the rate can recover; follow-ups carry on
 * stopped — a short break: over twice the limit with a real bounce among the new emails of the last 2 days
 *           (careful mode again 2 days after that bounce), or 2+ refusals as spam in 7 days (until one ages out)
 * The rate covers the last 7 days, or the last 30 new emails when fewer went out in 7 days (up to 30 days
 * back), so a quiet week does not forget a bad one, and sending less (careful mode) does not make the same
 * bounces weigh more. It decides only once 20+ new emails are in it.
 */
const BREAK_MS = 2 * DAY_MS;
export function bounceGuard(d = new Date()) {
  const on = getBool('bounce_guard_enabled');
  const limit = Math.max(0.5, getNum('bounce_guard_percent') || 5);
  const carefulDaily = Math.max(1, getNum('bounce_careful_daily') || 5);
  const now = d.toISOString();
  const since7 = new Date(d.getTime() - 7 * DAY_MS).toISOString();
  const cols = `COUNT(*) AS sent, COALESCE(SUM(${COUNTED}), 0) AS bad, COALESCE(SUM(m.status = 'bounced'), 0) AS anyb,
    COALESCE(SUM(m.status = 'bounced' AND m.bounce_type = 'blocked'), 0) AS blocked`;
  const intros = "m.kind = 'intro' AND m.status IN ('sent','bounced')";
  const week = q.get(`SELECT ${cols} FROM messages m WHERE ${intros} AND m.sent_at >= :since7 AND m.sent_at <= :now`, { since7, now });
  let s = week; let window = '7 days';
  if (week.sent < 30) {
    s = q.get(`SELECT ${cols} FROM (SELECT * FROM messages m WHERE ${intros} AND m.sent_at >= :since30 AND m.sent_at <= :now ORDER BY m.sent_at DESC LIMIT 30) m`,
      { since30: new Date(d.getTime() - 30 * DAY_MS).toISOString(), now });
    if (s.sent > week.sent) window = `last ${s.sent} new emails`;
  }
  const rate = pct(s.bad, s.sent);
  // The newest real bounce (by when that email was sent), and the refusals as spam this week, newest first.
  const lastBad = q.get(`SELECT MAX(m.sent_at) AS t FROM messages m WHERE ${intros} AND ${COUNTED} AND m.sent_at <= :now`, { now }).t;
  const spam = q.all(`SELECT m.sent_at FROM messages m WHERE ${intros} AND m.status = 'bounced' AND m.bounce_type = 'blocked'
    AND m.sent_at >= :since7 AND m.sent_at <= :now ORDER BY m.sent_at DESC`, { since7, now });
  const recentBad = lastBad && d.getTime() - new Date(lastBad).getTime() < BREAK_MS;
  let mode = 'normal'; let why = null; let resumes = null;
  if (on) {
    if (spam.length >= 2) { why = 'spam'; resumes = new Date(new Date(spam[1].sent_at).getTime() + 7 * DAY_MS + 60_000).toISOString(); }
    else if (s.sent >= 20 && rate > limit * 2 && recentBad) { why = 'rate'; resumes = new Date(new Date(lastBad).getTime() + BREAK_MS + 60_000).toISOString(); }
    if (why) mode = 'stopped';
    else if (s.sent >= 20 && rate > limit) mode = 'careful';
  }
  return {
    enabled: on, mode, why, paused: mode === 'stopped', careful: mode === 'careful', limit, carefulDaily,
    sent: s.sent, bounced: s.bad, rate, notCounted: s.anyb - s.bad, window,
    week: { sent: week.sent, bounced: week.bad, blocked: week.blocked, rate: pct(week.bad, week.sent) },
    resumes,
  };
}

const lastSentAt = () => q.get("SELECT MAX(sent_at) AS t FROM messages WHERE status IN ('sent','bounced')").t;

/** A new email whose time has come: inside the window (or catching up), under the daily limit, at today's random times. */
function introDue() {
  const inWindow = inSendWindow();
  if (!inWindow && catchUpUntil() == null) return { skipped: 'outside send window' };
  if (quotaStatus().remaining <= 0) return { skipped: 'daily limit reached' };
  const plan = sendPlan();
  if (!inWindow && plan.behind === 0) return { skipped: 'outside send window' };
  if (plan.due === 0) return { skipped: 'waiting for the first send time', next: plan.slots[0]?.at };
  if (plan.sent >= plan.due) return { skipped: 'waiting for the next send time', next: plan.next };
  const last = lastSentAt();
  const minGap = plan.spread ? (plan.behind > 1 ? catchUpMinutes(plan.sent) : 1) : gapMinutes(plan.sent);
  if (last && Date.now() - new Date(last).getTime() < minGap * 60000) return { skipped: 'spacing' };
  const id = nextToSend();
  return id ? { id } : { skipped: 'nothing approved' };
}

/** Minutes a follow-up waits after the last email of any kind: random like a person (stable per day). */
function followupGapMinutes(k, d = new Date()) {
  const spread = getBool('send_spread');
  const lo = spread ? Math.max(1, getNum('min_minutes_between_sends') || 2) : Math.max(0, getNum('min_minutes_between_sends'));
  const hi = spread ? Math.max(lo + 2, getNum('max_minutes_between_sends') || 20) : Math.max(lo, getNum('max_minutes_between_sends'));
  return lo + Math.round(seeded(zonedClock(d).key, `fu${k}`) * (hi - lo));
}

/** A follow-up, under its own daily limit, inside the send window, a random few minutes after the last email. */
function followupDue(d = new Date()) {
  const fq = followupQuota(d);
  if (fq.limit <= 0) return { skipped: 'follow-ups off' };
  if (fq.remaining <= 0) return { skipped: 'follow-up limit reached' };
  if (!inSendWindow(d)) return { skipped: 'outside send window' };
  const last = lastSentAt();
  if (last && d.getTime() - new Date(last).getTime() < followupGapMinutes(fq.sent, d) * 60000) return { skipped: 'spacing' };
  const id = nextFollowup(d);
  return id ? { id } : { skipped: 'no follow-up due' };
}

/**
 * Scheduler tick: send at most one approved message. New emails follow today's random send times and the
 * daily limit; follow-ups fill the time in between under their own limit; never two at once.
 */
export async function autoSendTick() {
  if (!getBool('auto_send_enabled') && !getBool('autopilot_enabled')) return { skipped: 'auto-send disabled' };
  if (bounceGuard().paused) return { skipped: 'bounce guard' };
  if (mailPause().paused) return { skipped: 'mailbox error' };
  const intro = introDue();
  if (intro.id) return sendOne(intro.id, { actor: 'scheduler' });
  const fu = followupDue();
  if (fu.id) return { ...(await sendOne(fu.id, { actor: 'scheduler' })), followup: true };
  return { skipped: intro.skipped, next: intro.next, followups: fu.skipped };
}

/**
 * The scheduler's sending step, every minute: after a mailbox error it first tests the connection again
 * (when the short wait is over), then sends whatever is due, so a dropped connection fixes itself.
 */
export async function sendCycle() {
  const rc = await reconnect();
  if (rc.reconnected) {
    const mins = getSetting('mail_last_outage_minutes');
    console.log(`[mailbox] connection is back${mins ? ` after ${mins} min` : ''}; sending carries on`);
    logActivity(null, 'mailbox_reconnected', `The mailbox connection is back${mins ? ` after ${mins} minutes` : ''}. Sending carries on by itself.`, 'scheduler');
  } else if (rc.error) console.error('[mailbox] still no connection:', rc.error, 'next test', rc.next);
  return { reconnect: rc, send: await autoSendTick() };
}

export function unsubscribeByToken(token) {
  const m = q.get('SELECT * FROM messages WHERE unsubscribe_token = :token LIMIT 1', { token });
  if (!m) return false;
  q.run("INSERT INTO suppressions (kind, value, reason, source) VALUES ('email', :v, 'opt_out', 'unsubscribe_link') ON CONFLICT DO NOTHING", { v: m.to_email });
  q.run("UPDATE companies SET status = 'DO_NOT_CONTACT', status_reason = 'Unsubscribed via link', status_locked = 1, updated_at = :now WHERE id = :id", { now: nowIso(), id: m.company_id });
  q.run("UPDATE messages SET status = 'cancelled', status_reason = 'Recipient unsubscribed' WHERE company_id = :id AND status IN ('draft','approved')", { id: m.company_id });
  logActivity(m.company_id, 'unsubscribed', { email: m.to_email }, 'recipient');
  return true;
}

// ---------------------------------------------------------------- Email studio (per-lead writing)

/** Verified facts the writer (human or local AI) is allowed to use. With { tech: false } the raw list of
 *  technologies is left out (the detailed email uses the audit's relevant tools instead). */
export function verifiedFacts(c, { tech = true } = {}) {
  const f = [];
  f.push(`Company: ${c.name} (${c.domain})`);
  if (c.industry) f.push(`Industry: ${c.industry}`);
  if (c.description && c.profile_url) f.push(`Their own description: ${c.description}`);
  if (c.services) f.push(`Services: ${c.services}`);
  if (c.us_presence && c.us_presence_url) f.push(`Location: ${c.us_presence}`);
  if (c.portfolio_note && c.portfolio_url) f.push(`Portfolio/workflow: ${c.portfolio_note}`);
  if (c.personalization && c.personalization_url) f.push(`Verified personalization: ${c.personalization}`);
  try {
    const facts = JSON.parse(c.scan_facts || '{}');
    (facts.caseStudies || []).slice(0, 3).forEach((x) => f.push(`Case study on their site: ${x.text}`));
    (facts.hiring || []).slice(0, 2).forEach((x) => f.push(`They are hiring: ${x.text}`));
    if (tech) (facts.tech || []).filter((t) => t.name !== 'Google Analytics').forEach((t) => f.push(`Their website uses ${t.name}`));
  } catch { /* none */ }
  return f;
}

export function studio(companyId) {
  const c = getCompany(companyId);
  if (!c) throw new Error('Company not found');
  const intro = buildIntro(c);
  const existing = q.get("SELECT id, status FROM messages WHERE company_id = :id AND kind = 'intro' AND status != 'cancelled' ORDER BY id DESC LIMIT 1", { id: companyId });
  return {
    suggestions: suggestions(c),
    audit: parseAudit(c),
    angle: angleFor(c),
    facts: verifiedFacts(c),
    draft: intro,
    aiEnabled: ai.isEnabled(),
    mode: getSetting('pipeline_mode'),
    canDraft: c.status === STATUS.READY && !existing,
    existing: existing || null,
    footer: footer(null),
  };
}

export async function aiDraft(companyId, opts = {}) {
  if (!ai.isEnabled()) throw new Error('AI writing is off. Add your free Groq API key in Settings → AI writing.');
  const c = getCompany(companyId);
  if (!c) throw new Error('Company not found');
  if (!c.personalization || !c.personalization_url) throw new Error('Set a verified personalization line first — the AI may only use verified facts.');
  const offer = offerKey(c.offer);
  return ai.draftEmail({
    company: c, facts: verifiedFacts(c), angle: angleFor(c), b2c: c.offer === 'C',
    offerPitch: getSetting(`offer_${offer}_pitch`), senderName: getSetting('sender_name'), senderCompany: getSetting('sender_company'),
    styleExample: getSetting('writing_style_example'), feedback: opts.feedback, greetName: firstName(c),
  });
}

const AUDIT_MAX_AGE = 30 * 86400_000;
export const parseAudit = (c) => { try { return c?.audit ? JSON.parse(c.audit) : null; } catch { return null; } };

/**
 * The website audit the detailed email is written from. Re-reads the site when there is no audit yet
 * or it is more than 30 days old, so the email describes the site as it is today.
 */
export async function ensureAudit(c, { refresh = false } = {}) {
  let audit = parseAudit(c);
  if (!refresh && audit && Date.now() - new Date(audit.at).getTime() < AUDIT_MAX_AGE) return audit;
  if (c.site_status === 'none' || isNoWebsiteDomain(c.domain) || (c.site_status === 'no_web' && c.contact_email)) {
    audit = auditNoWebsite(c, { email: c.contact_email || c.listing_email });
    saveAudit(c.id, audit);
    return audit;
  }
  if (['blocked', 'offline'].includes(c.site_status)) return audit;
  try {
    const s = await scanWebsite(c.website || c.domain);
    if (!s.pages.length) return audit;
    audit = auditSite(s.signals, c);
    saveAudit(c.id, audit);
  } catch { /* site unreachable right now: keep what we had */ }
  return audit;
}

function detailedDraft(c, audit, feedback) {
  const offer = offerKey(c.offer);
  return ai.draftDetailedEmail({
    company: c, audit, facts: verifiedFacts(c, { tech: false }), b2c: c.offer === 'C',
    offerPitch: getSetting(`offer_${offer}_pitch`), senderName: getSetting('sender_name'), senderCompany: getSetting('sender_company'),
    freeOffer: getSetting(audit.profile === 'agency' ? 'email_free_offer_agency' : 'email_free_offer'),
    styleExample: getSetting('writing_style_example'), feedback, greetName: firstName(c),
  });
}

/**
 * Write one email with AI and check it. With a website audit (and email style "detailed") the email names
 * what we saw on their site, what it usually costs them and what we would build; otherwise it is the short
 * note from verified facts. A draft that fails the check gets one rewrite with the reasons as feedback.
 * Returns { subject, body, problems, style, findings } — problems is empty when it passed.
 */
export async function writeEmail(companyId) {
  if (!ai.isEnabled()) throw new Error('AI writing is off. Add your free Groq API key in Settings → AI writing.');
  let c = getCompany(companyId);
  if (!c) throw new Error('Company not found');
  const audit = getSetting('email_style') === 'short' ? null : await ensureAudit(c);
  c = getCompany(companyId);
  const detailed = !!audit?.findings?.length;
  const opts = { style: detailed ? 'detailed' : 'short', findings: detailed ? audit.findings.slice(0, 3) : [] };
  const write = (feedback) => (detailed ? detailedDraft(c, audit, feedback) : aiDraft(companyId, { feedback }));
  let d = await write();
  let problems = validateDraft(d, c, opts);
  if (problems.length) {
    const second = await write(problems.join('; '));
    const p2 = validateDraft(second, c, opts);
    if (p2.length <= problems.length) { d = second; problems = p2; }
  }
  return { ...d, problems, style: opts.style, findings: opts.findings.map((f) => f.key) };
}

// Words and phrases that make an email read as AI- or template-written.
const AI_TELLS = /\b(impressed|amazing|stunning|vibrant|award[- ]winning|innovative|cutting[- ]edge|world[- ]class|delve|leverag\w*|elevat\w*|seamless\w*|streamlin\w*|synerg\w*|empower\w*|unlock\w*|robust|game[- ]changer|touch base|reach out|circle back|i came across|hope this (email )?finds you|at the forefront|testament|blend(s|ing)?|explore how|brief call to explore|strategic depth|design depth)\b/gi;

/** True when `a` repeats any run of n consecutive words from `b`. */
export function sharesPhrase(a, b, n = 7) {
  const norm = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  const wa = norm(a).join(' '); const wb = norm(b);
  for (let i = 0; i + n <= wb.length; i++) if (wa.includes(wb.slice(i, i + n).join(' '))) return true;
  return false;
}

/**
 * Automatic quality gate for AI-written emails sent without a human edit. Returns a list of problems.
 * style "detailed" = the longer email built from the website audit (90–210 words, must name what was seen).
 */
export function validateDraft({ subject, body }, c = {}, { style = 'short', findings = [] } = {}) {
  const problems = [];
  const s = String(subject || '').trim(); const b = String(body || '').trim();
  const words = b.split(/\s+/).filter(Boolean).length;
  const detailed = style === 'detailed';
  if (!s || s.length > 90) problems.push('subject missing or too long');
  if (detailed ? words < 75 || words > 210 : words < 35 || words > 180) problems.push(`body length ${words} words${detailed ? ' (write 110 to 170)' : ''}`);
  if (/\{\{|\}\}|\[[^\]]{1,40}\]|<[^>]+>/.test(s + b)) problems.push('placeholder or markup left in text');
  if (/https?:\/\/|www\./i.test(b)) problems.push('contains a link');
  if (/unsubscribe|opt[- ]out/i.test(b)) problems.push('contains its own opt-out line (added automatically)');
  if (/!/.test(b)) problems.push('contains an exclamation mark');
  if (/\b(as an ai|language model|i cannot)\b/i.test(b)) problems.push('model meta-text');
  const tells = (b.match(AI_TELLS) || []).map((x) => x.toLowerCase());
  if (tells.length) problems.push(`sounds machine-written ("${[...new Set(tells)].slice(0, 3).join('", "')}")`);
  if (/\b(collaboration|opportunity|synergy)\b/i.test(s)) problems.push('salesy subject');
  if (/[\u2014\u2013;]/.test(b)) problems.push('dashes or semicolons');
  const offer = c.offer ? getSetting(`offer_${offerKey(c.offer)}_pitch`) : '';
  if (offer && sharesPhrase(b, offer, 7)) problems.push('copies the offer description word for word');
  if (!detailed && words > 130) problems.push('too long for a first email');
  const known = `${c.description || ''} ${c.personalization || ''} ${findings.map((f) => `${f.observed} ${f.why} ${f.fix}`).join(' ')}`;
  if (/\$\s?\d|\d+\s?%/.test(b) && !/\$\s?\d|\d+\s?%/.test(known)) problems.push('mentions a number/percentage not in the facts');
  // Every website named must be theirs, spelled exactly (no shortened or invented domains).
  if (c.domain && !/\.no-website\.invalid$/.test(c.domain)) {
    const named = `${s} ${b}`.toLowerCase().match(/\b[a-z0-9][a-z0-9-]*\.(com|net|org|io|co|us|biz|info|ai|app|dev|agency|studio|design)\b/g) || [];
    const own = c.domain.toLowerCase().replace(/^www\./, '');
    const seen = findings.map((f) => f.observed).join(' ').toLowerCase(); // e.g. "sends buyers to Realtor.com"
    const wrong = named.filter((d) => d !== own && !own.endsWith(`.${d}`) && !d.endsWith(`.${own}`) && !seen.includes(d));
    if (wrong.length) problems.push(`names a website that is not theirs (${[...new Set(wrong)].join(', ')})`);
  }
  if (detailed) {
    const lc = b.toLowerCase();
    if (findings.length && !findings.some((f) => (f.keywords || []).some((k) => k && lc.includes(String(k).toLowerCase())))) problems.push('does not say what was noticed on their site');
    if (/\b(outdated|old-fashioned|poorly|terrible|ugly|broken|behind the times|struggling|miss(es|ing)? out)\b/i.test(b)) problems.push('judges their business');
    if (/^\s*[-*•]\s|^\s*\d+[.)]\s/m.test(b)) problems.push('uses a list');
  }
  const sender = String(getSetting('sender_name') || '').split(' ')[0];
  if (sender && !b.includes(sender)) problems.push('missing sign-off');
  return problems;
}

const AI_DOWN = /rate limit|reach Groq|rejected the API key|AI writing is off|Groq error 5/;
const MAX_AI_TRIES = 3;

/**
 * Autopilot: for today's free quota, create intros for READY companies, write each one with AI and approve it.
 * With AI on, a template is never approved: an email the AI could not write yet (Groq unreachable, rate limit)
 * stays a draft and is retried at the next hourly top-up; one that fails the quality check 3 times is left
 * for you in Outreach. Every message is still re-checked right before sending, within the daily limit.
 */
export async function runAutopilot({ actor = 'autopilot', onProgress } = {}) {
  const out = { drafted: 0, aiWritten: 0, aiRejected: 0, waitingForAi: 0, approved: 0, blocked: 0, followups: 0, notes: [] };
  const aiOn = ai.isEnabled();
  // Today's room: the rest of the daily limit minus intros already approved. With the B2B/B2C split on,
  // each side fills its own share, and the two are written in turn.
  // Emails the email checker is holding back do not take room: new ones may pass where they could not.
  const sp = segmentPlan();
  const nowP = { now: nowIso() };
  const rooms = sp.enabled
    ? (() => { const queued = countBySegment(`m.status = 'approved' AND m.kind = 'intro' AND ${SENDABLE}`, nowP); return SEGMENTS.map((s) => [s, Math.max(0, sp[s].left - queued[s])]); })()
    : [[null, Math.max(0, quotaStatus().remaining - q.get(`SELECT COUNT(*) AS n FROM messages m WHERE m.status = 'approved' AND m.kind = 'intro' AND ${SENDABLE}`, nowP).n)]];
  // Drafts already waiting (written in Email studio, or not yet written by AI), then fill the rest of the room.
  const perSide = rooms.map(([seg, room]) => {
    if (!room) return { waiting: [], fresh: [] };
    const waiting = q.all(`SELECT m.id, m.writer FROM messages m JOIN companies c ON c.id = m.company_id WHERE m.status = 'draft' AND m.kind = 'intro'
      AND m.ai_attempts < ${MAX_AI_TRIES} ${seg ? `AND ${SEG_SQL[seg]}` : ''} ORDER BY m.id LIMIT :n`, { n: room });
    return { waiting, fresh: room - waiting.length > 0 ? generateDrafts({ limit: room - waiting.length, segment: seg }).ids : [] };
  });
  const zip = (lists) => Array.from({ length: Math.max(0, ...lists.map((l) => l.length)) }, (_, i) => lists.map((l) => l[i])).flat().filter((x) => x !== undefined);
  const waiting = zip(perSide.map((p) => p.waiting));
  const fresh = zip(perSide.map((p) => p.fresh));
  out.drafted = fresh.length;
  const toWrite = aiOn ? [...waiting.filter((w) => !['ai', 'human'].includes(w.writer)).map((w) => w.id), ...fresh] : [];
  let down = null;
  for (const [i, id] of toWrite.entries()) {
    const m = q.get('SELECT * FROM messages WHERE id = :id', { id });
    const c = getCompany(m.company_id);
    if (down) { q.run('UPDATE messages SET ai_error = :e WHERE id = :id', { e: down, id }); out.waitingForAi++; continue; }
    onProgress?.(i, toWrite.length, `Reading ${c.domain} and writing email ${i + 1} of ${toWrite.length}`);
    try {
      const d = await writeEmail(c.id);
      if (d.problems.length) {
        out.aiRejected++;
        q.run('UPDATE messages SET ai_attempts = ai_attempts + 1, ai_error = :e WHERE id = :id', { e: `AI draft did not pass the check: ${d.problems.join(', ')}`, id });
        out.notes.push(`${c.name}: AI draft rejected (${d.problems.join(', ')}) — kept as a draft, tried again later`);
        continue;
      }
      q.run("UPDATE messages SET subject = :subject, body = :body, writer = 'ai', ai_error = NULL WHERE id = :id", { subject: d.subject, body: d.body, id });
      out.aiWritten++;
    } catch (e) {
      q.run('UPDATE messages SET ai_error = :e WHERE id = :id', { e: e.message, id });
      out.waitingForAi++;
      out.notes.push(`${c.name}: AI unavailable (${e.message}) — kept as a draft, tried again at the next hourly run`);
      if (AI_DOWN.test(e.message)) down = e.message; // don't hammer the API
    }
  }
  if (!aiOn && fresh.length) out.notes.push('No Groq key — emails use your templates');
  // With AI on, only emails written by AI or by you can go out.
  const ready = [...waiting.map((w) => w.id), ...fresh].filter((id) => !aiOn || ['ai', 'human'].includes(q.get('SELECT writer FROM messages WHERE id = :id', { id })?.writer));
  if (getBool('autopilot_review')) {
    // Review mode: autopilot finds, researches and writes; you approve each email before it can be sent.
    out.held = ready.length;
    if (getBool('followup_enabled')) out.followups = generateFollowups().ids.length;
    out.notes.push(`${out.held} email(s) waiting for your approval in Outreach`);
  } else {
    const appr = approveMessages(ready);
    out.approved = appr.approved.length; out.blocked = appr.blocked.length;
    if (getBool('followup_enabled')) {
      const fu = generateFollowups();
      out.followups = approveMessages(fu.ids).approved.length;
    }
  }
  if (out.waitingForAi) setSetting('ai_last_error', JSON.stringify({ at: nowIso(), error: down || out.notes[out.notes.length - 1] }));
  else if (out.aiWritten) setSetting('ai_last_error', '');
  logActivity(null, 'autopilot', out, actor);
  return out;
}

/**
 * Rewrite queued (not yet sent) intros with the current writing rules. A message keeps its status
 * when the new version passes the quality check; otherwise it stays as it was.
 */
export async function rewriteMessages(ids, { onProgress } = {}) {
  const out = { rewritten: 0, kept: 0, notes: [] };
  for (const [i, id] of ids.entries()) {
    const m = q.get("SELECT * FROM messages WHERE id = :id AND kind = 'intro' AND status IN ('draft','approved','blocked')", { id });
    if (!m) continue;
    const c = getCompany(m.company_id);
    onProgress?.(i, ids.length, `Rewriting the email to ${c?.name || m.to_email}`);
    try {
      const d = await writeEmail(m.company_id);
      if (d.problems.length) { out.kept++; out.notes.push(`${c.name}: new draft still had problems (${d.problems.join(', ')}) — kept the current one`); continue; }
      q.run("UPDATE messages SET subject = :subject, body = :body, writer = 'ai', ai_error = NULL WHERE id = :id", { subject: d.subject, body: d.body, id });
      logActivity(m.company_id, 'message_rewritten', { messageId: id, style: d.style }, 'user');
      out.rewritten++;
    } catch (e) {
      out.notes.push(`${c?.name || id}: ${e.message}`);
      if (/rate limit|reach Groq|rejected the API key|AI writing is off/.test(e.message)) break;
    }
  }
  return out;
}

/** Save a hand-edited (or AI-drafted, human-reviewed) intro as a draft. Still needs approval. */
export function createCustomDraft(companyId, { subject, body }) {
  const c = getCompany(companyId);
  if (!c) throw new Error('Company not found');
  if (c.status !== STATUS.READY) throw new Error(`Only READY companies can get an intro draft (status: ${c.status})`);
  if (q.get("SELECT id FROM messages WHERE company_id = :id AND kind = 'intro' AND status IN ('draft','approved','blocked','sent','bounced')", { id: companyId })) {
    throw new Error('This company already has an intro message');
  }
  subject = String(subject || '').trim(); body = String(body || '').trim();
  if (!subject || !body) throw new Error('Subject and body are required');
  if (/\{\{|\}\}/.test(subject + body)) throw new Error('Unfilled {{variables}} remain in the email');
  if (body.length > 2500) throw new Error('Email body is too long (max 2500 characters)');
  const token = crypto.randomBytes(12).toString('hex');
  const res = q.run(`INSERT INTO messages (company_id, kind, to_email, subject, body, unsubscribe_token, writer) VALUES (:cid, 'intro', :to, :subject, :body, :token, 'human')`, {
    cid: c.id, to: c.contact_email, subject, body, token,
  });
  logActivity(c.id, 'draft_created', { messageId: Number(res.lastInsertRowid), custom: true });
  return { id: Number(res.lastInsertRowid) };
}
