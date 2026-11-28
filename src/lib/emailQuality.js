// Address checks that need no network (the email checker's first layer):
//  - a typo in the inbox name ("infol@", "inof@", "contatc@"),
//  - a typo in a big mail provider's name ("gmial.com", "hotmail.con"),
//  - a throwaway (disposable) email domain.
// The throwaway list is disposable-email-domains (https://github.com/disposable-email-domains/disposable-email-domains),
// public domain (CC0 1.0), saved in disposable-domains.txt next to this file.
import fs from 'node:fs';
import { normalizeEmail, emailLocalPart, emailDomain, rootDomain } from './normalize.js';

let disposable = null;
function disposableSet() {
  if (!disposable) {
    try {
      disposable = new Set(fs.readFileSync(new URL('./disposable-domains.txt', import.meta.url), 'utf8')
        .split('\n').map((s) => s.trim().toLowerCase()).filter((s) => s && !s.startsWith('#')));
    } catch { disposable = new Set(); }
  }
  return disposable;
}

/** Edit distance with swapped neighbours counted as one edit ("inof" → "info" is 1). */
export function editDistance(a, b) {
  const m = a.length; const n = b.length;
  if (Math.abs(m - n) > 2) return 3;
  const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[m][n];
}

// Shared inbox names a typo is checked against (5+ letters, plus "info"), and real inbox names that
// are one letter away from them, so they are never flagged.
const ROLE_WORDS = ['info', 'hello', 'contact', 'office', 'sales', 'admin', 'enquiries', 'inquiries', 'enquiry', 'inquiry', 'booking', 'bookings',
  'reservations', 'orders', 'service', 'support', 'email', 'marketing', 'reception', 'frontdesk', 'appointments', 'careers', 'partners', 'partnerships', 'studio'];
const REAL_NAMES = new Set(['infos', 'sale', 'admins', 'order', 'services', 'contacts', 'emails', 'studios', 'partner', 'offices', 'reservation',
  'appointment', 'career', 'enquire', 'inquire', 'booked', 'serve', 'served', 'supports', 'salesman', 'inform', 'infra', 'into']);

// Neighbouring keys on a QWERTY keyboard.
const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
const NEAR = {};
ROWS.forEach((row, r) => [...row].forEach((ch, i) => {
  NEAR[ch] = [row[i - 1], row[i + 1], ROWS[r - 1]?.[i], ROWS[r - 1]?.[i + 1], ROWS[r + 1]?.[i], ROWS[r + 1]?.[i - 1]].filter(Boolean).join('');
}));
/** Same letters, two neighbours swapped ("inof" / "info"). */
const swapped = (a, b) => a.length === b.length && [...a].sort().join('') === [...b].sort().join('') && editDistance(a, b) === 1;

/** "infol" → "info" when the inbox name is one slip away from a shared inbox name; otherwise null. */
export function inboxTypo(local) {
  const base = String(local || '').toLowerCase().split(/[._+-]/)[0].replace(/\d+$/, '');
  if (base === 'inf') return 'info';
  if (base.length < 4 || ROLE_WORDS.includes(base) || REAL_NAMES.has(base)) return null;
  for (const w of ROLE_WORDS) {
    if (Math.abs(w.length - base.length) > 1) continue;
    if (editDistance(base, w) !== 1) continue;
    // A missing letter in a short word is often a name (amin ≈ admin): a dropped letter is only flagged
    // when the word is long enough that what is left is not a word or name of its own (and for "helo").
    if (base.length < w.length && w.length < 6 && base !== 'helo') continue;
    // An extra letter counts only at the end ("infol", "infop") or as a doubled letter ("contactt"):
    // a letter in front is usually a real name ("rsales", "esales" for e-commerce).
    if (base.length > w.length && !base.startsWith(w) && !/(.)\1/.test(base)) continue;
    // A different letter counts only when it sits next to the right one on the keyboard ("imfo"), so names
    // like "salem" are not taken for "sales".
    if (base.length === w.length && !swapped(base, w)) {
      const i = [...base].findIndex((ch, k) => ch !== w[k]);
      if (!(NEAR[w[i]] || '').includes(base[i])) continue;
    }
    return w;
  }
  return null;
}

// Big free mail providers: a domain one slip away from one of these is a typo ("gmial.com").
// Names under 5 letters (aol, att, msn, me, live) are left out: real companies use look-alike domains.
const PROVIDERS = ['gmail.com', 'googlemail.com', 'yahoo.com', 'ymail.com', 'rocketmail.com', 'hotmail.com', 'outlook.com', 'icloud.com', 'comcast.net',
  'verizon.net', 'sbcglobal.net', 'bellsouth.net', 'protonmail.com', 'charter.net', 'earthlink.net', 'optonline.net', 'frontier.com', 'windstream.net'];

// Real mail services that happen to be one letter away from a provider above.
const REAL_SERVICES = new Set(['mail.com', 'email.com', 'gmx.com', 'gmx.net', 'aol.com', 'live.com', 'msn.com', 'me.com', 'mac.com', 'att.net', 'cox.net',
  'zoho.com', 'yahoo.ca', 'yahoo.co.uk', 'hotmail.ca', 'hotmail.co.uk', 'outlook.ca', 'icloud.ca', 'charter.com', 'frontier.net', 'verizon.com', 'comcast.com']);

/** "gmial.com" → "gmail.com"; null when the domain is not a near-miss of a big provider. */
export function providerTypo(domain) {
  const d = String(domain || '').toLowerCase();
  if (!d || PROVIDERS.includes(d) || REAL_SERVICES.has(d)) return null;
  for (const p of PROVIDERS) if (editDistance(d, p) === 1) return p;
  return null;
}

export const isDisposable = (domain) => disposableSet().has(String(domain || '').toLowerCase());

/**
 * What is wrong with this address, in plain words, or null when it looks right.
 * companyDomain: a typo-looking or listed-as-throwaway domain is accepted when it IS the company's own website domain.
 */
export function addressIssue(email, companyDomain) {
  const e = normalizeEmail(email);
  if (!e) return { kind: 'syntax', reason: 'Not a valid email address' };
  const local = emailLocalPart(e); const domain = emailDomain(e);
  const own = companyDomain && rootDomain(domain) === rootDomain(companyDomain);
  const p = own ? null : providerTypo(domain);
  if (p) return { kind: 'domain_typo', reason: `"${domain}" looks like a typo of ${p}`, suggestion: `${local}@${p}` };
  // A business's own website domain is never a throwaway service for it (the public list has a few mistakes).
  if (!own && (isDisposable(domain) || isDisposable(rootDomain(domain)))) return { kind: 'disposable', reason: `${domain} is a throwaway email service` };
  const w = inboxTypo(local);
  if (w) return { kind: 'inbox_typo', reason: `"${local}@" looks like a typo of "${w}@" (as written on their site)`, suggestion: `${w}@${domain}` };
  return null;
}
