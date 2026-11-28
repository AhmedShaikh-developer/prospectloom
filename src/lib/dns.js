// Zero-credit deliverability signals from DNS: does the email domain have a mail server that still exists?
// This does NOT prove a mailbox exists — it rules out dead domains and closed mail accounts.
import dns from 'node:dns/promises';
import { getSetting } from './settings.js';
import { rootDomain } from './normalize.js';

// A public resolver is asked again when this computer's DNS times out (home routers often do).
const publicResolver = new dns.Resolver({ timeout: 4000, tries: 2 });
publicResolver.setServers(['1.1.1.1', '8.8.8.8']);
const DEFINITE = new Set(['ENOTFOUND', 'ENODATA']); // the answer is "does not exist", not a hiccup

async function ask(kind, name) {
  try { return { ok: await dns[kind](name) }; } catch (e) {
    if (DEFINITE.has(e.code)) return { err: e.code };
    try { return { ok: await publicResolver[kind](name) }; } catch (e2) { return { err: e2.code || e2.message, temporary: !DEFINITE.has(e2.code) }; }
  }
}

const PROVIDERS = [
  [/\.mail\.protection\.outlook\.com$|\.olc\.protection\.outlook\.com$|hotmail\.com$|outlook\.com$/, 'Microsoft 365'],
  [/(^|\.)google(mail)?\.com$|googlemail\.com$|\.l\.google\.com$/, 'Google'],
  [/secureserver\.net$/, 'GoDaddy'], [/zoho\.(com|eu|in|com\.au)$/, 'Zoho'], [/yahoodns\.net$/, 'Yahoo'], [/hostinger\.com$/, 'Hostinger'],
  [/ionos\.|1and1\./, 'IONOS'], [/pphosted\.com$/, 'Proofpoint'], [/mimecast\.com$/, 'Mimecast'], [/emailsrvr\.com$/, 'Rackspace'],
  [/messagingengine\.com$/, 'Fastmail'], [/icloud\.com$|me\.com$/, 'iCloud'], [/privateemail\.com$|registrar-servers\.com$/, 'Namecheap'],
  [/barracudanetworks\.com$/, 'Barracuda'], [/protonmail\.ch$/, 'Proton'], [/titan\.email$/, 'Titan'], [/ovh\.net$/, 'OVH'], [/mailgun\.org$/, 'Mailgun'],
];
/** Who runs this domain's email, from its mail server names ("Microsoft 365", "Google", …), or null. */
export function providerOf(hosts = []) {
  for (const h of hosts) for (const [re, name] of PROVIDERS) if (re.test(String(h).toLowerCase())) return name;
  return null;
}

export const MAIL_STATES = {
  ok: 'Mail server found and it exists',
  no_mx: 'No mail server is listed for this domain',
  null_mx: 'The domain says it accepts no email',
  mx_dead: 'The mail server listed for this domain no longer exists (a closed email account)',
  domain_gone: 'The email domain no longer exists',
  unknown: 'DNS could not answer right now',
};

const deadDetail = (provider) => `The ${provider ? `${provider} ` : ''}mail server listed for this domain no longer exists (a closed email account)`;
const mxCache = new Map(); // domain -> { at, result }
const TTL = { ok: 6 * 3600_000, unknown: 0, other: 3600_000 };

/**
 * Can this domain receive email? Returns { state, ok, provider, hosts, detail }, state being:
 *  ok          — it lists a mail server and that server exists
 *  no_mx       — no mail server is listed
 *  null_mx     — the domain publishes "no mail here" (RFC 7505)
 *  mx_dead     — every listed mail server is gone (e.g. a closed Microsoft 365 account)
 *  domain_gone — the domain itself no longer exists
 *  unknown     — DNS could not answer right now (temporary: ask again later)
 * ok is true / false, or null when unknown.
 */
export async function mailServer(domain, { fresh = false } = {}) {
  const d = String(domain || '').toLowerCase().trim();
  const out = (state, extra = {}) => ({ state, ok: state === 'ok' ? true : state === 'unknown' ? null : false, provider: null, hosts: [], detail: MAIL_STATES[state], ...extra });
  if (!d) return out('domain_gone', { detail: 'No email domain' });
  if (getSetting('dns_mode') === 'mock') {
    // Test mode: the domain name says what to answer (or a test sets it: dns_mock_overrides = {"domain": "state"}).
    let forced = null;
    try { forced = JSON.parse(getSetting('dns_mock_overrides') || '{}')[d] || null; } catch { /* none */ }
    const closedM365 = { provider: 'Microsoft 365', hosts: [`${d.replace(/\./g, '-')}.mail.protection.outlook.com`], detail: deadDetail('Microsoft 365') };
    if (forced) return out(forced, forced === 'mx_dead' ? closedM365 : {});
    if (d.includes('gonedomain')) return out('domain_gone');
    if (d.includes('nullmx')) return out('null_mx');
    if (d.includes('deadmx')) return out('mx_dead', closedM365);
    if (d.includes('nomx')) return out('no_mx');
    if (d.includes('dnsdown')) return out('unknown');
    const provider = d.includes('m365') ? 'Microsoft 365' : d.includes('gws') || d === 'gmail.com' ? 'Google' : null;
    return out('ok', { hosts: ['mx.mock'], provider });
  }
  const hit = mxCache.get(d);
  if (!fresh && hit && Date.now() - hit.at < (TTL[hit.result.state] ?? TTL.other)) return hit.result;
  let result;
  const mx = await ask('resolveMx', d);
  if (mx.err) result = mx.temporary ? out('unknown', { detail: `DNS could not answer right now (${mx.err})` }) : out(mx.err === 'ENOTFOUND' ? 'domain_gone' : 'no_mx');
  else {
    const recs = mx.ok.slice().sort((a, b) => a.priority - b.priority);
    const hosts = recs.map((r) => r.exchange).filter((h) => h && h !== '.');
    if (!recs.length) result = out('no_mx');
    else if (!hosts.length) result = out('null_mx');
    else {
      // The listed server must exist itself: a Microsoft 365 or Google account that was closed leaves
      // the MX record behind, pointing at a name that no longer resolves — every email to it bounces.
      let alive = false; let unsure = false;
      for (const h of hosts.slice(0, 4)) {
        const a = await ask('resolve4', h);
        if (a.ok?.length) { alive = true; break; }
        const aaaa = await ask('resolve6', h);
        if (aaaa.ok?.length) { alive = true; break; }
        if (a.temporary || aaaa.temporary) unsure = true;
      }
      const provider = providerOf(hosts);
      result = alive ? out('ok', { hosts, provider, detail: `${provider || 'Mail server'} found and it exists` })
        : unsure ? out('unknown', { hosts, provider, detail: 'The mail server could not be looked up right now' })
          : out('mx_dead', { hosts, provider, detail: deadDetail(provider) });
    }
  }
  mxCache.set(d, { at: Date.now(), result });
  return result;
}

/** Is DNS working at all from here? (A dead connection must not look like dead mail servers.) */
let netCheck = { at: 0, ok: true };
export async function networkOk() {
  if (getSetting('dns_mode') === 'mock') return getSetting('dns_mock_offline') !== '1';
  if (Date.now() - netCheck.at < 60_000) return netCheck.ok;
  const r = await ask('resolveMx', 'google.com');
  netCheck = { at: Date.now(), ok: !!r.ok?.length };
  return netCheck.ok;
}

/** Older callers: { ok: true|false|null, detail, records }. */
export async function hasMx(domain) {
  const r = await mailServer(domain);
  return { ok: r.ok, detail: r.state === 'unknown' ? `${r.detail}; retry later` : r.detail, records: r.hosts, state: r.state, provider: r.provider };
}

async function txt(name) {
  try { return (await dns.resolveTxt(name)).map((r) => r.join('')); } catch { return []; }
}

/**
 * Free email-authentication check for a domain (SPF, DMARC, common DKIM selectors).
 * Used for (a) your own sending domain — deliverability — and (b) a lead's domain as a
 * "real business mail domain" signal.
 */
export async function mailAuth(domain) {
  const d = String(domain || '').toLowerCase();
  if (getSetting('dns_mode') === 'mock') {
    const ok = !d.includes('nomx');
    return { domain: d, mx: ok, spf: ok ? 'v=spf1 include:_spf.mail.hostinger.com ~all' : null, dmarc: ok ? 'v=DMARC1; p=none' : null, dkim: ok ? 'hostingermail1' : null, spfIncludesHostinger: ok };
  }
  const [mx, rootTxt, dmarcTxt] = await Promise.all([hasMx(d), txt(d), txt(`_dmarc.${d}`)]);
  const spf = rootTxt.find((t) => t.toLowerCase().startsWith('v=spf1')) || null;
  const dmarc = dmarcTxt.find((t) => t.toLowerCase().startsWith('v=dmarc1')) || null;
  let dkim = null;
  for (const sel of ['hostingermail-a', 'hostingermail-b', 'hostingermail1', 'hostingermail2', 'default', 'google', 'selector1', 'selector2', 'k1', 's1']) {
    const name = `${sel}._domainkey.${d}`;
    // Hostinger publishes DKIM as a CNAME to its own zone; Node's resolver can time out
    // following it, so resolve the CNAME first and read the TXT at the target.
    let recs = await txt(name);
    if (!recs.length) {
      const target = await dns.resolveCname(name).then((r) => r[0]).catch(() => null);
      if (target) recs = await txt(target);
    }
    if (recs.some((r) => /p=[A-Za-z0-9+/]/.test(r))) { dkim = sel; break; } // an empty p= is a revoked key
  }
  return { domain: d, mx: mx.ok, spf, dmarc, dkim, spfIncludesHostinger: !!spf && /hostinger/i.test(spf) };
}

// ---------------------------------------------------------------- does the website's domain still exist?
// Map listings (OpenStreetMap) are often years old: many websites have expired. A public resolver
// tells "domain no longer exists" (NXDOMAIN) apart from a temporary lookup problem (publicResolver, above).
const stateCache = new Map();

async function resolves(host) {
  try { await dns.lookup(host); return true; } catch { return false; }
}

/**
 * 'alive'    — the website host (or its www/bare twin) resolves
 * 'nxdomain' — the domain itself no longer exists (expired / deleted)
 * 'no_web'   — the domain exists but has no working web address
 * 'unknown'  — DNS could not answer right now (treat as temporary)
 */
export async function domainState(hostOrDomain) {
  const host = String(hostOrDomain || '').toLowerCase().replace(/^https?:\/\//, '').split(/[/:?#]/)[0];
  if (!host) return 'unknown';
  if (getSetting('dns_mode') === 'mock') return host.includes('deadsite') ? 'nxdomain' : host.includes('noweb') ? 'no_web' : 'alive';
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host === 'localhost') return 'alive';
  const cached = stateCache.get(host);
  if (cached && Date.now() - cached.at < 6 * 3600_000) return cached.state;
  const twin = host.startsWith('www.') ? host.slice(4) : `www.${host}`;
  let state;
  if ((await resolves(host)) || (await resolves(twin))) state = 'alive';
  else {
    try {
      await publicResolver.resolveSoa(rootDomain(host) || host);
      state = 'no_web';
    } catch (e) {
      state = e.code === 'ENOTFOUND' ? 'nxdomain' : e.code === 'ENODATA' ? 'no_web' : e.code === 'ESERVFAIL' ? 'no_web' : 'unknown';
    }
  }
  stateCache.set(host, { state, at: Date.now() });
  return state;
}

/** Keep only results whose website domain still exists (used before importing map listings). */
export async function dropDeadSites(results, { concurrency = 12 } = {}) {
  // Businesses without a website (found by their listed email) have no site to check.
  const out = results.filter((r) => r.noWebsite && !r.ownDomain); let dead = 0;
  const check = results.filter((r) => !(r.noWebsite && !r.ownDomain));
  for (let i = 0; i < check.length; i += concurrency) {
    const chunk = check.slice(i, i + concurrency);
    const states = await Promise.all(chunk.map((r) => domainState(r.website || r.domain)));
    chunk.forEach((r, j) => { if (states[j] === 'nxdomain') dead++; else out.push(r); });
  }
  return { results: out, dead };
}
