// Phase 10: reply handling, bounces, opt-outs and the local sales pipeline.
import { q, nowIso, logActivity } from '../db/index.js';
import { normalizeEmail, emailDomain, rootDomain } from '../lib/normalize.js';
import { getSetting, setSetting } from '../lib/settings.js';
import { addSuppression, runDedup } from './suppression.js';
import { getCompany, reevaluate } from './companies.js';
import * as imap from '../integrations/imap.js';
import { PIPELINE_STAGES } from '../lib/constants.js';

const OPT_OUT = /\b(unsubscribe|remove me|take me off|opt[\s-]?out|stop (emailing|contacting|sending)|do not (contact|email)|don't (contact|email)|no more emails|remove (us|our)|please remove)\b/i;
const NEGATIVE = /\b(not interested|no thanks|no thank you|not a (good )?fit|we('re| are) (all )?set|not at this time|not right now|pass on this|we('re| are) good|already have (a|an|our))\b/i;
const POSITIVE = /\b(interested|let'?s (talk|chat|connect)|happy to (chat|talk|connect)|schedule|book a|calendar|calendly|sounds good|tell me more|send (me )?(over|more)|pricing|rates|availability|available (on|next|this)|set up a (call|time)|hop on a call|would love to)\b/i;
const AUTO = /^(automatic reply|auto(-|matic)? ?reply|out of (the )?office|ooo\b|away from|on vacation|autoreply|abwesenheit)/i;
const BOUNCE_FROM = /^(mailer-daemon|postmaster|mail-daemon|bounce)/i;
const BOUNCE_SUBJECT = /(undeliver|delivery status notification|mail delivery (failed|subsystem)|returned mail|delivery failure|failure notice|could not be delivered|message not delivered)/i;

/** Strip quoted history so we classify only what the person wrote. */
export function latestText(text) {
  const lines = String(text || '').split('\n');
  const out = [];
  for (const l of lines) {
    if (/^\s*>/.test(l)) continue;
    if (/^On .+wrote:\s*$/i.test(l.trim()) || /^-{2,}\s*Original Message/i.test(l.trim()) || /^From: .+/i.test(l.trim())) break;
    out.push(l);
  }
  return out.join('\n').trim();
}

export function classify({ from = '', subject = '', text = '', headers = '' }) {
  if (BOUNCE_FROM.test(from) || BOUNCE_SUBJECT.test(subject)) return 'bounce';
  if (/auto-submitted:\s*auto-(replied|generated)/i.test(headers) || /x-autoreply/i.test(headers) || AUTO.test(subject.trim())) return 'auto_reply';
  const body = latestText(text);
  const s = `${subject.replace(/^(re|fw|fwd):\s*/i, '')}\n${body}`;
  if (OPT_OUT.test(body) || /^\s*unsubscribe\s*$/i.test(subject)) return 'opt_out';
  if (NEGATIVE.test(s)) return 'negative';
  if (POSITIVE.test(body)) return 'positive';
  return 'neutral';
}

// ---------------------------------------------------------------- what a bounce message says happened
// Read from its text and status codes. Only "hard" and "blocked" count against your domain (bounce guard).
const B_DELAY = /(\(delay\)|delivery (has been |is )?delayed|delayed mail|message (is |has been )?delayed|this is a warning|warning: (message|delivery)|will (continue to |keep )?(retry|try)|still (being )?(retried|trying)|has not yet been delivered|not been delivered yet)/i;
const B_FORWARD = /(could ?n['’o]?t be forwarded|cannot be forwarded|external forwarding|5\.7\.520|forwarding (is )?(not allowed|disabled|blocked|failed))/i;
const B_HARD = /(\b5\.1\.\d{1,2}\b|\b5\.4\.(1|4|6|310|312)\b|\b5\.2\.1\b|user unknown|unknown user|no such (user|recipient|mailbox|address|account)|(mailbox|recipient|address|user|account) (is )?(unavailable|not found|does not exist|doesn['’]?t exist|unknown|invalid|disabled|inactive|deactivated|suspended|closed)|does not exist|doesn['’]t exist|invalid (recipient|address|mailbox)|recipient (address )?rejected|address rejected|host or domain name not found|domain (name )?not found|name service error|no mx\b|null mx|unrouteable|unable to route|no route to host|host not found|bad destination)/i;
// 5.1.10 alone is not domain-wide: Microsoft Exchange uses it for one missing mailbox ("RecipientNotFound");
// only the null MX form (556 5.1.10, RFC 7505) means the whole domain takes no email.
const B_DOMAIN = /(host or domain name not found|domain (name )?not found|name service error|no mx\b|null mx|\b5\.1\.2\b|\b556[ -]5\.1\.10\b|\b5\.4\.4\b|unrouteable|unable to route|host not found|bad destination)/i;
const B_BLOCKED = /(spam|blacklist|blocklist|block list|listed (at|in|on|by)|spamhaus|barracuda|reputation|\b5\.7\.(1|23|25|26|27|28|350|509|510|511|606|705|708|750)\b|policy (violation|reasons|rejection)|rejected for policy|content rejected|message (was )?(blocked|rejected) (due|because|by|as)|(sender|ip|client host)( address)?( \[[^\]]*\])? (is |was )?(blocked|rejected|listed)|dmarc|spf (check )?fail|not authori[sz]ed to send|unauthenticated)/i;
// The sending server gave up after retrying for a day or more: their server never accepted or refused the address.
const B_EXPIRED = /(\b5\.4\.7\b|next delivery time|delivery time expired|message expired|retry (time(out)?|period) (exceeded|expired)|been in the queue too long|i['’]?ve been trying (to deliver|for)|maximum (queue )?time exceeded|too long in queue)/i;
const B_SOFT = /(mailbox (is )?full|over ?quota|quota exceeded|insufficient (system )?storage|\b5\.2\.2\b|\b4\.\d{1,2}\.\d{1,3}\b|\b4\d\d[ -]|temporar(y|ily)|try again later|too many (connections|messages|recipients)|maximum number of concurrent|rate limit|greylist|graylist|deferred|timed? ?out|connection (refused|timed out|reset))/i;

export const BOUNCE_TYPES = {
  hard: 'The address or its domain does not exist',
  forward: 'Delivered, but their own forwarding rule failed (not counted against you)',
  expired: 'Their server did not take it for over a day, so the sending server gave up (not counted against you)',
  blocked: 'Their mail server refused our email (spam or policy filter)',
  soft: 'Temporary problem: mailbox full or server busy (not counted against you)',
  delay: 'Only a warning: delivery is delayed, the server keeps trying',
};

const inbox = (e) => String(e || '').toLowerCase().split('@')[0].replace(/\+.*$/, '');
/** The address the bounce is about (its Final-Recipient line), when it is a normal email address. */
function failedRecipient(text) {
  const m = String(text || '').match(/Final-Recipient:\s*rfc822;\s*<?([^\s>]+)>?/i);
  const e = m ? m[1].toLowerCase() : '';
  return /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(e) && !/^imcea/.test(e) ? e : null;
}

/**
 * delay | forward | expired | hard | blocked | soft — anything unclear is treated as hard (the safe side).
 * sentTo: the address we emailed. When the bounce is about a different mailbox (orders@ passed it on to pat@,
 * and pat@ does not exist), our email was accepted and their own forwarding failed: 'forward'.
 */
export function bounceType({ subject = '', text = '', sentTo = '' } = {}) {
  const t = `${subject}\n${text}`;
  if (B_DELAY.test(t) && !/(permanent(ly)?|could not be delivered|wasn['’]t delivered|undeliverable|failed permanently|delivery (has )?failed|no further attempts|will be deleted)/i.test(t)) return 'delay';
  if (B_FORWARD.test(t)) return 'forward';
  let kind = B_HARD.test(t) ? 'hard' : B_EXPIRED.test(t) ? 'expired' : B_BLOCKED.test(t) ? 'blocked' : B_SOFT.test(t) ? 'soft' : 'hard';
  const failed = sentTo ? failedRecipient(text) : null;
  if ((kind === 'hard' || kind === 'blocked') && failed && inbox(failed) !== inbox(sentTo)) kind = 'forward';
  return kind;
}
/** The whole domain cannot receive email (as opposed to one mailbox). */
export const domainBounce = (text) => B_DOMAIN.test(String(text || ''));

/**
 * Read stored bounces again: ones recorded before bounce types existed get a type, and "hard" ones that newer
 * rules recognise as a forwarding failure or a delivery that expired are corrected (both stay suppressed).
 * Returns how many changed.
 */
export function backfillBounceTypes() {
  let n = 0;
  for (const m of q.all("SELECT id, to_email, bounce_type FROM messages WHERE status = 'bounced' AND (bounce_type IS NULL OR bounce_type = 'hard')")) {
    const r = q.get("SELECT id, subject, snippet FROM replies WHERE message_ref = :id AND classification = 'bounce' ORDER BY id DESC LIMIT 1", { id: m.id });
    let kind = r ? bounceType({ subject: r.subject, text: r.snippet, sentTo: m.to_email }) : 'hard';
    if (kind === 'delay') kind = 'hard'; // it was recorded as a bounce: keep it counted
    if (m.bounce_type === 'hard' && !['forward', 'expired'].includes(kind)) continue; // only these two corrections
    if (kind === m.bounce_type) continue;
    q.run('UPDATE messages SET bounce_type = :k, status_reason = :r WHERE id = :id', { k: kind, r: `Bounce received: ${BOUNCE_TYPES[kind]}`, id: m.id });
    if (r) q.run('UPDATE replies SET bounce_type = :k WHERE id = :id', { k: kind, id: r.id });
    n++;
  }
  return n;
}

export function extractBouncedRecipient(text) {
  const t = String(text || '');
  const m = t.match(/Final-Recipient:\s*rfc822;\s*<?([^\s>]+)>?/i) || t.match(/Original-Recipient:\s*rfc822;\s*<?([^\s>]+)>?/i);
  if (m) return normalizeEmail(m[1]);
  const ours = getSetting('sender_email').toLowerCase();
  const candidates = [...t.matchAll(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi)].map((x) => x[0].toLowerCase()).filter((e) => e !== ours && !/mailer-daemon|postmaster/.test(e));
  return normalizeEmail(candidates[0] || '');
}

function matchMessage({ inReplyTo, references, from }) {
  const ids = [inReplyTo, ...(Array.isArray(references) ? references : String(references || '').split(/\s+/))].filter(Boolean);
  for (const id of ids) {
    const m = q.get('SELECT * FROM messages WHERE message_id = :id', { id });
    if (m) return m;
  }
  if (from) {
    const m = q.get("SELECT * FROM messages WHERE to_email = :e AND status IN ('sent','bounced') ORDER BY sent_at DESC LIMIT 1", { e: from });
    if (m) return m;
    const d = emailDomain(from);
    if (d) {
      const byDomain = q.get(`SELECT m.* FROM messages m JOIN companies c ON c.id = m.company_id WHERE c.domain IN (:d, :r) AND m.status IN ('sent','bounced') ORDER BY m.sent_at DESC LIMIT 1`, { d, r: rootDomain(d) });
      if (byDomain) return byDomain;
    }
  }
  return null;
}

// ---------------------------------------------------------------- out of office
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
/**
 * When is this person back? Reads dates like "11/9 - 11/15", "until November 15th", "back on Monday".
 * Returns the last date mentioned (within 60 days of the message), or null.
 */
export function returnDate(text, received = new Date()) {
  const t = String(text || '').toLowerCase();
  const at = new Date(received);
  const y0 = at.getUTCFullYear();
  const cands = [];
  const push = (y, m, d) => {
    if (m < 0 || m > 11 || d < 1 || d > 31) return;
    let dt = new Date(Date.UTC(y ?? y0, m, d));
    if (y == null && dt < at - 30 * 86400_000) dt = new Date(Date.UTC(y0 + 1, m, d));
    if (dt >= at - 86400_000 && dt <= at.getTime() + 60 * 86400_000) cands.push(dt);
  };
  const yr = (v) => (v ? (v.length === 2 ? 2000 + Number(v) : Number(v)) : null);
  for (const m of t.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g)) push(yr(m[3]), Number(m[1]) - 1, Number(m[2]));
  for (const m of t.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?/g)) push(yr(m[3]), MONTHS.indexOf(m[1]), Number(m[2]));
  for (const m of t.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*(?:,?\s*(\d{4}))?/g)) push(yr(m[3]), MONTHS.indexOf(m[2]), Number(m[1]));
  if (!cands.length) {
    const w = t.match(/\b(?:back|return(?:ing)?|in the office|until|till)\s+(?:on\s+)?(?:next\s+)?(sun|mon|tue|wed|thu|fri|sat)[a-z]*/);
    if (w) { const dt = new Date(at); do dt.setUTCDate(dt.getUTCDate() + 1); while (dt.getUTCDay() !== DAYS.indexOf(w[1])); cands.push(new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate()))); }
  }
  return cands.length ? new Date(Math.max(...cands)) : null;
}

/**
 * An out-of-office answer never cancels the follow-up: it waits until the day after they are back
 * (or a week, when no date is given).
 */
export function applyOutOfOffice(replyId) {
  const r = q.get('SELECT * FROM replies WHERE id = :id', { id: replyId });
  if (!r?.company_id) return null;
  const back = returnDate(`${r.subject}\n${r.snippet}`, r.received_at);
  const after = new Date((back ? back.getTime() : new Date(r.received_at).getTime() + 6 * 86400_000) + 86400_000);
  const iso = new Date(Date.UTC(after.getUTCFullYear(), after.getUTCMonth(), after.getUTCDate())).toISOString();
  q.run('UPDATE replies SET ooo_until = :b WHERE id = :id', { b: back ? back.toISOString().slice(0, 10) : null, id: replyId });
  const c = q.get('SELECT followup_after FROM companies WHERE id = :id', { id: r.company_id });
  if (!c.followup_after || c.followup_after < iso) {
    q.run('UPDATE companies SET followup_after = :a WHERE id = :id', { a: iso, id: r.company_id });
    logActivity(r.company_id, 'out_of_office', { back: back ? back.toISOString().slice(0, 10) : 'no date given', followupFrom: iso.slice(0, 10) }, 'imap');
  }
  return iso;
}

/** Out-of-office replies received before this rule existed. */
export function backfillOutOfOffice() {
  for (const r of q.all("SELECT r.id FROM replies r JOIN companies c ON c.id = r.company_id WHERE r.classification = 'auto_reply' AND c.followup_after IS NULL AND r.ooo_until IS NULL")) applyOutOfOffice(r.id);
}

/** Process one inbound message (used by IMAP sync and by tests). */
const SYSTEM_SENDER = /^(no-?reply|do-?not-?reply|donotreply|notifications?|notify|alerts?|news(letter)?|mailer|updates?|billing|security|accounts?|team|support|marketing|info|hello)@/i;

/**
 * Is this inbox message related to your outreach? True when it answers one of your sent emails
 * (In-Reply-To / References) or comes from someone you emailed before it arrived.
 * Welcome emails, login codes, newsletters and your own tests are not replies.
 */
export function relatedToOutreach({ from, date, inReplyTo, references, subject }) {
  const ours = getSetting('sender_email').toLowerCase();
  if (!from || from === ours) return false;
  const ids = [inReplyTo, ...(Array.isArray(references) ? references : String(references || '').split(/\s+/))].filter(Boolean);
  for (const id of ids) {
    if (q.get("SELECT 1 FROM mail_history WHERE direction = 'out' AND message_id = :id", { id })) return true;
    if (q.get('SELECT 1 FROM messages WHERE message_id = :id', { id })) return true;
  }
  if (SYSTEM_SENDER.test(from) && !/^re:/i.test(subject || '')) return false;
  const at = date || nowIso();
  return !!q.get("SELECT 1 FROM mail_history WHERE direction = 'out' AND email = :e AND (date IS NULL OR date <= :at) LIMIT 1", { e: from, at });
}

/** Re-check older unmatched inbox messages with the rule above (keeps the 'waiting' count honest). */
export function reclassifyUnmatched() {
  let changed = 0;
  for (const r of q.all("SELECT * FROM replies WHERE company_id IS NULL AND classification IN ('positive','neutral','negative') AND handled = 0")) {
    if (!relatedToOutreach({ from: r.from_email, date: r.received_at, subject: r.subject })) {
      q.run("UPDATE replies SET classification = 'other', handled = 1 WHERE id = :id", { id: r.id });
      changed++;
    }
  }
  return changed;
}

export function processInbound(msg) {
  const messageId = msg.messageId || `${msg.from}-${msg.date}-${msg.subject}`;
  if (q.get('SELECT id FROM replies WHERE message_id = :id', { id: messageId })) return { duplicate: true };
  const from = normalizeEmail(msg.from);
  let classification = classify({ from, subject: msg.subject, text: msg.text, headers: msg.headers });
  let target = null;
  let bouncedEmail = '';
  let kind = null;
  if (classification === 'bounce') {
    bouncedEmail = extractBouncedRecipient(msg.text);
    if (bouncedEmail) target = q.get("SELECT * FROM messages WHERE to_email = :e AND status = 'sent' ORDER BY sent_at DESC LIMIT 1", { e: bouncedEmail });
    if (!target) target = matchMessage({ inReplyTo: msg.inReplyTo, references: msg.references });
    kind = bounceType({ subject: msg.subject, text: msg.text, sentTo: target?.to_email });
  } else {
    target = matchMessage({ inReplyTo: msg.inReplyTo, references: msg.references, from });
  }
  const companyId = target?.company_id ?? null;
  if (!companyId && classification !== 'bounce' && classification !== 'auto_reply'
    && !relatedToOutreach({ from, date: msg.date, inReplyTo: msg.inReplyTo, references: msg.references, subject: msg.subject })) {
    classification = 'other'; // not about your outreach: kept, but not "waiting for you"
  }
  const res = q.run(`INSERT INTO replies (company_id, message_ref, from_email, subject, snippet, classification, message_id, received_at, handled, bounce_type)
    VALUES (:cid, :mref, :from, :subject, :snippet, :cls, :mid, :at, :handled, :bt)`, {
    cid: companyId, mref: target?.id ?? null, from: from || msg.from, subject: msg.subject, snippet: latestText(msg.text).slice(0, 1200),
    cls: classification, mid: messageId, at: msg.date || nowIso(), handled: ['auto_reply', 'other'].includes(classification) || kind === 'delay' ? 1 : 0, bt: kind,
  });
  const replyId = Number(res.lastInsertRowid);
  if (from && classification !== 'bounce') {
    q.run(`INSERT INTO mail_history (direction, folder, uid, message_id, email, domain, subject, date) VALUES ('in', :folder, :uid, :mid, :e, :d, :s, :date) ON CONFLICT DO NOTHING`, {
      folder: msg.folder || 'INBOX', uid: msg.uid ?? null, mid: messageId, e: from, d: emailDomain(from), s: msg.subject, date: msg.date || nowIso(),
    });
  }
  if (!companyId) return { replyId, classification, matched: false, bounceType: kind };

  const now = nowIso();
  const cancelPending = (why) => q.run("UPDATE messages SET status = 'cancelled', status_reason = :why WHERE company_id = :cid AND status IN ('draft','approved')", { why, cid: companyId });
  switch (classification) {
    case 'bounce': {
      if (kind === 'delay') break; // a warning only: their server is still trying, nothing has failed
      const email = target.to_email; // the address we emailed (a forwarding failure names their other mailbox)
      q.run("UPDATE messages SET status = 'bounced', status_reason = :r, bounce_type = :k WHERE id = :id", { r: `Bounce received: ${BOUNCE_TYPES[kind]}`, k: kind, id: target.id });
      if (kind === 'hard' || kind === 'forward' || kind === 'expired') {
        // The address does not reach anyone (or their server would not take it for a day): never email it again.
        q.run("UPDATE companies SET status = 'BOUNCED', status_reason = :r, updated_at = :now WHERE id = :cid", { r: `Bounce for ${email}: ${BOUNCE_TYPES[kind]}`, now, cid: companyId });
        addSuppression({ kind: 'email', value: email, reason: 'bounce', source: 'imap' });
        cancelPending('Address bounced');
        if (kind === 'hard' && domainBounce(msg.text)) markDomainDead(emailDomain(email), now);
      } else if (kind === 'blocked') {
        // Their server refused us (spam or policy): the address may be fine, but do not send it more for now.
        q.run('UPDATE companies SET status_reason = :r, updated_at = :now WHERE id = :cid', { r: `Their mail server refused our email (spam or policy filter): ${email}`, now, cid: companyId });
        cancelPending('Their mail server refused our last email (spam or policy filter)');
        logActivity(companyId, 'deliverability_alert', { email, subject: msg.subject, note: 'A mail server refused our email as spam or for policy. Two of these in a week stop sending until it clears.' }, 'imap');
      } else {
        // soft: mailbox full or server busy. Nothing is suppressed; the address may well work later.
        q.run('UPDATE companies SET status_reason = :r, updated_at = :now WHERE id = :cid', { r: `Temporary delivery problem for ${email} (mailbox full or server busy)`, now, cid: companyId });
      }
      break;
    }
    case 'opt_out':
      addSuppression({ kind: 'email', value: from, reason: 'opt_out', source: 'reply' });
      q.run("UPDATE companies SET status = 'DO_NOT_CONTACT', status_reason = 'Opt-out reply received', status_locked = 1, updated_at = :now WHERE id = :cid", { now, cid: companyId });
      cancelPending('Recipient opted out');
      break;
    case 'auto_reply':
      applyOutOfOffice(replyId); // out-of-office: the follow-up waits until they are back
      break;
    default:
      q.run("UPDATE companies SET status = 'REPLIED', status_reason = :r, updated_at = :now WHERE id = :cid", { r: `Reply received (${classification})`, now, cid: companyId });
      cancelPending('Prospect replied');
      if (classification === 'positive' && !q.get('SELECT id FROM opportunities WHERE company_id = :cid', { cid: companyId })) {
        q.run("INSERT INTO opportunities (company_id, stage, notes) VALUES (:cid, 'qualified_conversation', :n)", { cid: companyId, n: `Positive reply from ${from} on ${now.slice(0, 10)}` });
      }
  }
  logActivity(companyId, `reply_${classification}`, { from, subject: msg.subject, replyId, ...(kind ? { bounceType: kind } : {}) }, 'imap');
  return { replyId, classification, matched: true, companyId, bounceType: kind };
}

/** A bounce said the whole domain cannot receive email: other leads with an address there wait too. */
function markDomainDead(domain, now) {
  if (!domain) return;
  const rows = q.all(`SELECT id FROM companies WHERE status IN ('READY','HOLD_VERIFY','RESEARCHING') AND lower(contact_email) LIKE :pat`, { pat: `%@${domain.toLowerCase()}` });
  for (const r of rows) {
    q.run("UPDATE companies SET mx_valid = 0, mx_state = 'mx_dead', mx_checked_at = :now WHERE id = :id", { now, id: r.id });
    reevaluate(r.id, 'bounce_domain');
  }
}

/** Sync Sent + INBOX from Hostinger. Progress markers (last UID) are persisted. */
export async function syncMailbox() {
  if (!imap.isConfigured()) throw new Error('IMAP is not configured (Settings → Hostinger mailbox)');
  reclassifyUnmatched();
  backfillOutOfOffice();
  const stats = { sentScanned: 0, sentRecipients: 0, inboxScanned: 0, replies: 0, bounces: 0, optOuts: 0, unmatched: 0 };
  const sent = await imap.fetchFolder('sent', Number(getSetting('imap_last_uid_sent') || 0));
  const ours = getSetting('sender_email').toLowerCase();
  let maxSent = Number(getSetting('imap_last_uid_sent') || 0);
  const recipients = new Set();
  for (const m of sent.messages) {
    stats.sentScanned++;
    maxSent = Math.max(maxSent, m.uid);
    for (const to of m.to) {
      if (!to || to === ours) continue;
      q.run(`INSERT INTO mail_history (direction, folder, uid, message_id, email, domain, subject, date) VALUES ('out', :folder, :uid, :mid, :e, :d, :s, :date) ON CONFLICT DO NOTHING`, {
        folder: sent.folder, uid: m.uid, mid: m.messageId, e: to, d: emailDomain(to), s: m.subject, date: m.date,
      });
      recipients.add(to);
      stats.sentRecipients++;
    }
  }
  setSetting('imap_last_uid_sent', maxSent);
  // Companies you already emailed from this mailbox are marked as contacted right away
  // (sending re-checks this too, so nobody gets a second intro either way).
  const touched = new Set();
  for (const to of recipients) {
    q.all(`SELECT id FROM companies WHERE (contact_email = :e OR domain = :d) AND status NOT IN ('SENT','FOLLOW_UP','REPLIED','BOUNCED','DO_NOT_CONTACT')`, { e: to, d: emailDomain(to) })
      .forEach((r) => touched.add(r.id));
  }
  for (const id of touched) { runDedup(getCompany(id)); reevaluate(id, 'mailbox_sent_folder'); }
  stats.markedContacted = touched.size;
  const inbox = await imap.fetchFolder('inbox', Number(getSetting('imap_last_uid_inbox') || 0));
  let maxIn = Number(getSetting('imap_last_uid_inbox') || 0);
  for (const m of inbox.messages) {
    stats.inboxScanned++;
    maxIn = Math.max(maxIn, m.uid);
    const r = processInbound(m);
    if (r.duplicate) continue;
    if (!r.matched) { stats.unmatched++; continue; }
    if (r.classification === 'bounce') stats.bounces++;
    else if (r.classification === 'opt_out') stats.optOuts++;
    else if (r.classification !== 'auto_reply') stats.replies++;
  }
  setSetting('imap_last_uid_inbox', maxIn);
  setSetting('imap_last_sync', nowIso());
  q.run(`INSERT INTO runs (kind, started_at, finished_at, status, stats, report) VALUES ('imap', :now, :now, 'ok', :stats, :report)`, {
    now: nowIso(), stats: JSON.stringify(stats),
    report: `Mailbox sync: ${stats.sentScanned} sent msgs (${stats.sentRecipients} recipients), ${stats.inboxScanned} inbox msgs → ${stats.replies} replies, ${stats.bounces} bounces, ${stats.optOuts} opt-outs, ${stats.unmatched} unmatched`,
  });
  return stats;
}

export function listReplies({ classification, handled, other } = {}) {
  const where = []; const p = {};
  if (classification) { where.push('r.classification = :cls'); p.cls = classification; }
  else if (other !== '1') where.push("r.classification != 'other'");
  if (handled !== undefined && handled !== '') { where.push('r.handled = :h'); p.h = Number(handled); }
  return q.all(`SELECT r.*, c.name AS company_name, c.domain, c.followup_after,
      m.id AS answer_id, m.status AS answer_status, m.body AS answer_body, m.send_after AS answer_at, m.sent_at AS answer_sent_at, m.status_reason AS answer_reason
    FROM replies r LEFT JOIN companies c ON c.id = r.company_id
    LEFT JOIN messages m ON m.id = (SELECT id FROM messages WHERE reply_ref = r.id AND status != 'cancelled' ORDER BY id DESC LIMIT 1)
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY r.received_at DESC LIMIT 300`, p);
}

export function updateReply(id, { classification, handled }) {
  const r = q.get('SELECT * FROM replies WHERE id = :id', { id });
  if (!r) throw new Error('Reply not found');
  if (classification && classification !== r.classification) {
    q.run('UPDATE replies SET classification = :c WHERE id = :id', { c: classification, id });
    if (classification === 'opt_out' && r.from_email) {
      addSuppression({ kind: 'email', value: r.from_email, reason: 'opt_out', source: 'manual_reclassify' });
      if (r.company_id) q.run("UPDATE companies SET status = 'DO_NOT_CONTACT', status_reason = 'Opt-out (reclassified)', status_locked = 1 WHERE id = :id", { id: r.company_id });
    }
    if (classification === 'positive' && r.company_id && !q.get('SELECT id FROM opportunities WHERE company_id = :cid', { cid: r.company_id })) {
      q.run("INSERT INTO opportunities (company_id, stage, notes) VALUES (:cid, 'qualified_conversation', 'Created from reclassified reply')", { cid: r.company_id });
    }
    logActivity(r.company_id, 'reply_reclassified', { from: r.classification, to: classification });
  }
  if (handled !== undefined) q.run('UPDATE replies SET handled = :h WHERE id = :id', { h: handled ? 1 : 0, id });
}

export function suggestedResponse(replyId) {
  const r = q.get('SELECT r.*, c.name, c.dm_name, c.offer FROM replies r LEFT JOIN companies c ON c.id = r.company_id WHERE r.id = :id', { id: replyId });
  if (!r) throw new Error('Reply not found');
  const first = (r.dm_name || '').split(' ')[0] || 'there';
  const name = getSetting('sender_name');
  if (r.classification === 'positive') {
    return `Hi ${first},\n\nThanks for getting back to me — glad this is relevant. The easiest next step is a free 20–30 minute qualification call where we map the workflow and see whether a small paid discovery/technical planning phase makes sense.\n\nWould any of these work for you? [propose 2–3 times]\n\nBest,\n${name}`;
  }
  if (r.classification === 'negative') return `Hi ${first},\n\nUnderstood — thanks for letting me know. I won't follow up on this.\n\nBest,\n${name}`;
  return `Hi ${first},\n\nThanks for your reply. [respond to their question]\n\nBest,\n${name}`;
}

// ---- Pipeline ----
export function listOpportunities() {
  return q.all('SELECT o.*, c.name AS company_name, c.domain, c.offer FROM opportunities o JOIN companies c ON c.id = o.company_id ORDER BY o.updated_at DESC');
}

export function upsertOpportunity({ id, company_id, stage, value, notes }) {
  if (stage && !PIPELINE_STAGES.some(([k]) => k === stage)) throw new Error('Invalid stage');
  if (id) {
    q.run('UPDATE opportunities SET stage = COALESCE(:stage, stage), value = COALESCE(:value, value), notes = COALESCE(:notes, notes), updated_at = :now WHERE id = :id', {
      stage, value: value === '' || value == null ? null : Number(value), notes, now: nowIso(), id,
    });
    logActivity(company_id ?? null, 'opportunity_updated', { id, stage, value });
    return q.get('SELECT * FROM opportunities WHERE id = :id', { id });
  }
  const res = q.run('INSERT INTO opportunities (company_id, stage, value, notes) VALUES (:cid, :stage, :value, :notes)', {
    cid: company_id, stage: stage || 'qualified_conversation', value: value ? Number(value) : null, notes,
  });
  return q.get('SELECT * FROM opportunities WHERE id = :id', { id: Number(res.lastInsertRowid) });
}
