import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.env.DB_PATH = path.join(os.tmpdir(), `ll-unit-emailcheck-${process.pid}.db`);
process.env.APP_MODE = 'test';
process.env.ENV_FILE = '/nonexistent';
process.env.ALLOW_PRIVATE_FETCH = '1';
process.env.LOOPBACK_ONLY_FETCH = '1';

const { q } = await import('../../src/db/index.js');
const { setSetting } = await import('../../src/lib/settings.js');
const { addressIssue, inboxTypo, providerTypo } = await import('../../src/lib/emailQuality.js');
const { mailServer, providerOf } = await import('../../src/lib/dns.js');
const { bounceType, domainBounce, processInbound, backfillBounceTypes } = await import('../../src/services/replies.js');
const { bounceGuard, warmupPlan, nextToSend, nextFollowup, quotaStatus } = await import('../../src/services/outreach.js');
const { preSendCheck, applyCheck, recheckLeads, stillPublished } = await import('../../src/services/mailcheck.js');

for (const [k, v] of Object.entries({ daily_send_limit: '15', warmup_enabled: '0', send_timezone: 'UTC', bounce_guard_enabled: '1', bounce_guard_percent: '5', bounce_careful_daily: '5', segment_split_enabled: '0', sender_email: 'me@sender-example.com' })) setSetting(k, v);

let n = 0;
function company(extra = {}) {
  n++;
  const domain = extra.domain || `lead-${n}.com`;
  return Number(q.run(`INSERT INTO companies (name, domain, offer, status, contact_email, email_evidence_type, email_source_url, email_source_confirmed, email_checked_at, mx_valid)
    VALUES (:name, :domain, 'A', :status, :email, :ev, :src, :conf, :checked, 1)`, {
    name: `Lead ${n}`, domain, status: extra.status || 'READY', email: extra.email || `info@${domain}`, ev: extra.ev ?? null, src: extra.src ?? null,
    conf: extra.conf ?? null, checked: extra.checked ?? null,
  }).lastInsertRowid);
}
function message(cid, kind = 'intro', status = 'approved', extra = {}) {
  const c = q.get('SELECT contact_email FROM companies WHERE id = :id', { id: cid });
  return Number(q.run(`INSERT INTO messages (company_id, kind, to_email, subject, body, status, sent_at, approved_at, message_id, bounce_type)
    VALUES (:cid, :kind, :to, 's', 'b', :status, :sent, :appr, :mid, :bt)`, {
    cid, kind, to: extra.to || c.contact_email, status, sent: extra.sent ?? (['sent', 'bounced'].includes(status) ? new Date().toISOString() : null),
    appr: status === 'approved' ? new Date(Date.now() - 1000 * (1000 - n)).toISOString() : null, mid: extra.mid ?? null, bt: extra.bt ?? null,
  }).lastInsertRowid);
}
const msg = (id) => q.get('SELECT * FROM messages WHERE id = :id', { id });
const co = (id) => q.get('SELECT * FROM companies WHERE id = :id', { id });

// ---------------------------------------------------------------- 1. the address itself
test('address check: typos in the inbox name and in big providers, and throwaway services; real names pass', () => {
  for (const [local, want] of [['infol', 'info'], ['inof', 'info'], ['imfo', 'info'], ['contatc', 'contact'], ['contactt', 'contact'], ['helo', 'hello'], ['offce', 'office'], ['reservatons', 'reservations']]) {
    assert.equal(inboxTypo(local), want, local);
  }
  for (const ok of ['info', 'info1', 'infos', 'sales', 'sale', 'rsales', 'esales', 'amin', 'salem', 'main', 'mark', 'hello', 'office', 'jane.doe', 'admin']) assert.equal(inboxTypo(ok), null, ok);
  assert.equal(providerTypo('gmial.com'), 'gmail.com');
  assert.equal(providerTypo('gmail.con'), 'gmail.com');
  assert.equal(providerTypo('hotmial.com'), 'hotmail.com');
  for (const ok of ['gmail.com', 'mail.com', 'live.com', 'yahoo.co.uk', 'acme-example.com']) assert.equal(providerTypo(ok), null, ok);
  assert.equal(addressIssue('jo@mailinator.com').kind, 'disposable');
  assert.equal(addressIssue('jo@gmial.com').kind, 'domain_typo');
  assert.equal(addressIssue('jo@gmial.com').suggestion, 'jo@gmail.com');
  assert.equal(addressIssue('infol@pizza-example.com', 'pizza-example.com').suggestion, 'info@pizza-example.com');
  // a look-alike domain that IS the company's own website is fine
  assert.equal(addressIssue('info@gmial.com', 'gmial.com'), null);
  assert.equal(addressIssue('hello@acme-example.com', 'acme-example.com'), null);
  assert.equal(addressIssue('not an email').kind, 'syntax');
});

// ---------------------------------------------------------------- 2. the mail server
test('mail server: who runs it, and every state the checker knows (test DNS)', async () => {
  assert.equal(providerOf(['acme-com.mail.protection.outlook.com']), 'Microsoft 365');
  assert.equal(providerOf(['aspmx.l.google.com']), 'Google');
  assert.equal(providerOf(['mailstore1.secureserver.net']), 'GoDaddy');
  assert.equal(providerOf(['mx.unknown-host.net']), null);
  assert.equal((await mailServer('fine-example.com')).state, 'ok');
  assert.equal((await mailServer('fine-m365.com')).provider, 'Microsoft 365');
  for (const [d, state, ok] of [['x-deadmx.com', 'mx_dead', false], ['x-nullmx.com', 'null_mx', false], ['x-nomx.com', 'no_mx', false], ['x-gonedomain.com', 'domain_gone', false], ['x-dnsdown.com', 'unknown', null]]) {
    const r = await mailServer(d);
    assert.equal(r.state, state, d); assert.equal(r.ok, ok, d);
  }
});

// ---------------------------------------------------------------- 3. what a bounce says happened
const DSN = {
  domainGone: 'This is the mail system at host relay.example.net.\n\n<info@pizza-example.com>: Host or domain name not found. Name service error for name=pizza-example-com.mail.protection.outlook.com type=A: Host not found',
  mailboxGone: '<maria@studio-example.com>: host mx01.example.net[192.0.2.1] said: 450 4.7.1 [EAB] 550-Requested action not taken: mailbox unavailable (in reply to RCPT TO command)',
  userUnknown: '550 5.1.1 The email account that you tried to reach does not exist.',
  busy: '<jo@agency-example.com>: host agency-example.mail.protection.outlook.com refused to talk to me: 421 4.3.2 The maximum number of concurrent server connections has exceeded a limit',
  full: '552 5.2.2 The recipient mailbox is full',
  forward: "Your email couldn't be forwarded from info@cafe-example.com to another email address.\nRemote server returned '550 5.7.520 Access denied, Your organization does not allow external forwarding.'",
  spam: '554 5.7.1 Service unavailable; Client host [192.0.2.7] blocked using Spamhaus',
  delay: 'Delivery Status Notification (Delay)\nThis is a warning message only. The server will retry for another 3 days.',
  // the sending server gave up: their server never took the email within a day
  expired: 'The message was received at Tue, 1 Dec 2026 15:24:37 +0000\nfrom sender@sender-example.com and addressed to info@salon-example.com.\nStatus: 551 5.4.7 Next delivery time PT94878.7S > PT86400S\nThe message will be deleted from the queue.\nNo further attempts will be made to deliver it.\nAction: failed\nStatus: 5.4.7',
  // the same sending server, but their server said the mailbox does not exist: a real bounce
  relayHard: 'The message was received at Tue, 1 Dec 2026 15:24:37 +0000\nStatus: 550 5.1.1 <info@salon-example.com>: Recipient address rejected: User unknown\nThe message will be deleted from the queue.\nNo further attempts will be made to deliver it.\nFinal-Recipient: rfc822;info@salon-example.com',
  // we emailed orders@, their account passed it on to pat@, and pat@ does not exist
  alias: '** Address not found **\nYour message wasn\'t delivered to pat@grill-example.com because the address couldn\'t be found.\nFinal-Recipient: rfc822; pat@grill-example.com\nAction: failed\nStatus: 5.1.3',
};
test('bounce types: address gone, refused as spam, temporary, forwarding failure, a delay warning', () => {
  assert.equal(bounceType({ text: DSN.domainGone }), 'hard');
  assert.equal(domainBounce(DSN.domainGone), true);
  assert.equal(bounceType({ text: DSN.mailboxGone }), 'hard');
  assert.equal(domainBounce(DSN.mailboxGone), false);
  // Microsoft Exchange: one mailbox missing (5.1.10 RecipientNotFound) is not a dead domain; a null MX (556 5.1.10) is
  const exchange = "info@realty-example.com\nRemote Server returned '550 5.1.10 RESOLVER.ADR.RecipientNotFound; Recipient not found by SMTP address lookup'";
  assert.equal(bounceType({ text: exchange }), 'hard');
  assert.equal(domainBounce(exchange), false);
  assert.equal(domainBounce('556 5.1.10 Recipient address rejected: domain does not accept mail'), true);
  assert.equal(bounceType({ text: DSN.userUnknown }), 'hard');
  assert.equal(bounceType({ text: DSN.busy }), 'soft');
  assert.equal(bounceType({ text: DSN.full }), 'soft');
  assert.equal(bounceType({ text: DSN.forward }), 'forward');
  assert.equal(bounceType({ text: DSN.spam }), 'blocked');
  assert.equal(bounceType({ subject: 'Delivery Status Notification (Delay)', text: DSN.delay }), 'delay');
  assert.equal(bounceType({ subject: 'Undelivered Mail Returned to Sender', text: '' }), 'hard', 'unclear is treated as a real bounce');
  assert.equal(bounceType({ text: DSN.expired }), 'expired');
  assert.equal(bounceType({ text: DSN.relayHard }), 'hard', '"no further attempts" alone does not make it an expired delivery');
  assert.equal(bounceType({ text: DSN.alias, sentTo: 'orders@grill-example.com' }), 'forward', 'a bounce about another of their mailboxes');
  assert.equal(bounceType({ text: DSN.alias, sentTo: 'pat@grill-example.com' }), 'hard');
  assert.equal(bounceType({ text: DSN.alias, sentTo: 'Pat+news@grill-example.com' }), 'hard', 'case and +tags are the same mailbox');
  assert.equal(bounceType({ text: 'Final-Recipient: rfc822; info@grill-example.local\n550 5.1.1 User unknown', sentTo: 'info@grill-example.com' }), 'hard', 'an internal name for the same inbox');
});

test('each bounce type is handled its own way: only gone addresses are suppressed; a delay changes nothing', () => {
  const run = (text, subject = 'Undelivered Mail Returned to Sender') => {
    const cid = company({ status: 'SENT' }); const id = message(cid, 'intro', 'sent', { mid: `<m${n}@sender-example.com>` });
    const fu = message(cid, 'follow_up', 'approved');
    const r = processInbound({ messageId: `<dsn${n}@relay>`, from: 'mailer-daemon@relay.example.net', subject, text: `${text}\nFinal-Recipient: rfc822; ${msg(id).to_email}`, date: new Date().toISOString() });
    return { cid, id, fu, r, supp: !!q.get("SELECT 1 FROM suppressions WHERE kind = 'email' AND value = :e", { e: msg(id).to_email }) };
  };
  const hard = run(DSN.mailboxGone);
  assert.equal(hard.r.bounceType, 'hard'); assert.equal(msg(hard.id).bounce_type, 'hard'); assert.equal(co(hard.cid).status, 'BOUNCED'); assert.ok(hard.supp);
  assert.equal(msg(hard.fu).status, 'cancelled');
  const fwd = run(DSN.forward);
  assert.equal(msg(fwd.id).bounce_type, 'forward'); assert.equal(co(fwd.cid).status, 'BOUNCED'); assert.ok(fwd.supp);
  const soft = run(DSN.busy);
  assert.equal(msg(soft.id).bounce_type, 'soft'); assert.equal(co(soft.cid).status, 'SENT'); assert.equal(soft.supp, false);
  assert.equal(msg(soft.fu).status, 'approved', 'a temporary problem keeps the follow-up');
  const spam = run(DSN.spam);
  assert.equal(msg(spam.id).bounce_type, 'blocked'); assert.equal(spam.supp, false); assert.equal(msg(spam.fu).status, 'cancelled');
  assert.ok(q.get("SELECT 1 FROM activity WHERE action = 'deliverability_alert' AND company_id = :c", { c: spam.cid }));
  const exp = run(DSN.expired);
  assert.equal(msg(exp.id).bounce_type, 'expired'); assert.equal(co(exp.cid).status, 'BOUNCED'); assert.ok(exp.supp);
  // a forwarding failure inside their company: the address WE emailed is the one not to email again
  const ac = company({ status: 'SENT', domain: 'grill-example.com', email: 'orders@grill-example.com' });
  const am = message(ac, 'intro', 'sent', { mid: '<alias1@sender-example.com>' });
  const ar = processInbound({ messageId: '<dsn-alias@relay>', from: 'mailer-daemon@googlemail.com', subject: 'Delivery Status Notification (Failure)', text: DSN.alias, inReplyTo: '<alias1@sender-example.com>', date: new Date().toISOString() });
  assert.equal(ar.bounceType, 'forward'); assert.equal(msg(am).bounce_type, 'forward');
  assert.ok(q.get("SELECT 1 FROM suppressions WHERE kind = 'email' AND value = :e", { e: msg(am).to_email }));
  const delay = run(DSN.delay, 'Delivery Status Notification (Delay)');
  assert.equal(delay.r.bounceType, 'delay'); assert.equal(msg(delay.id).status, 'sent'); assert.equal(co(delay.cid).status, 'SENT'); assert.equal(msg(delay.fu).status, 'approved');
  assert.equal(q.get('SELECT handled FROM replies WHERE id = :id', { id: delay.r.replyId }).handled, 1);
  // A bounce saying the whole domain cannot receive email puts other leads on that domain on hold too
  const other = company({ domain: 'pizza-example.com', email: 'sales@pizza-example.com' });
  const gone = company({ status: 'SENT', domain: 'pizza-example.net', email: 'info@pizza-example.com' });
  const gm = message(gone, 'intro', 'sent');
  processInbound({ messageId: '<dsn-domain@relay>', from: 'mailer-daemon@relay.example.net', subject: 'Undelivered Mail Returned to Sender', text: `${DSN.domainGone}\nFinal-Recipient: rfc822; info@pizza-example.com`, date: new Date().toISOString() });
  assert.equal(msg(gm).bounce_type, 'hard');
  assert.equal(co(other).mx_state, 'mx_dead'); assert.notEqual(co(other).status, 'READY');
});

test('older bounces get their type from the stored bounce text (unclear ones stay counted)', () => {
  const cid = company({ status: 'BOUNCED' });
  const a = message(cid, 'intro', 'bounced');
  q.run("INSERT INTO replies (company_id, message_ref, from_email, subject, snippet, classification, message_id, received_at) VALUES (:c, :m, 'postmaster@x', 'Undeliverable', :s, 'bounce', :mid, :at)",
    { c: cid, m: a, s: DSN.forward, mid: `<old${a}>`, at: new Date().toISOString() });
  const b = message(cid, 'intro', 'bounced');
  q.run('UPDATE messages SET bounce_type = NULL WHERE id IN (:a, :b)', { a, b });
  assert.ok(backfillBounceTypes() >= 2);
  assert.equal(msg(a).bounce_type, 'forward');
  assert.equal(msg(b).bounce_type, 'hard');
  // "hard" bounces read again with newer rules: an expired delivery is corrected; a real one stays
  const stored = (text) => {
    const id = message(cid, 'intro', 'bounced', { bt: 'hard' });
    q.run("INSERT INTO replies (company_id, message_ref, from_email, subject, snippet, classification, message_id, received_at) VALUES (:c, :m, 'postmaster@x', 'Undeliverable', :s, 'bounce', :mid, :at)",
      { c: cid, m: id, s: text, mid: `<re${id}>`, at: new Date().toISOString() });
    return id;
  };
  const e = stored(DSN.expired); const h = stored(DSN.mailboxGone); const s2 = stored(DSN.busy);
  assert.equal(backfillBounceTypes(), 1);
  assert.equal(msg(e).bounce_type, 'expired');
  assert.equal(msg(h).bounce_type, 'hard');
  assert.equal(msg(s2).bounce_type, 'hard', 'only the two new corrections are made to a stored hard bounce');
  assert.equal(backfillBounceTypes(), 0, 'nothing changes the second time');
});

// ---------------------------------------------------------------- 4. the bounce guard
test('bounce guard: only real bounces count; careful above 5%, a 2-day break when a new bounce takes it over 10%, a stop after 2 spam refusals', () => {
  q.run('DELETE FROM messages');
  const cid = company({ status: 'SENT' });
  const add = (status, bt = null, ago = 3600_000) => message(cid, 'intro', status, { bt, sent: new Date(Date.now() - ago).toISOString() });
  for (let i = 0; i < 36; i++) add('sent');
  add('bounced', 'hard'); add('bounced', 'forward'); add('bounced', 'soft'); add('bounced', 'forward');
  let g = bounceGuard();
  assert.equal(g.mode, 'normal'); assert.equal(g.bounced, 1); assert.equal(g.notCounted, 3); assert.equal(g.sent, 40);
  add('bounced', 'hard'); add('bounced', null); // a bounce without a type counts as real
  g = bounceGuard();
  assert.equal(g.bounced, 3); assert.equal(g.mode, 'careful'); assert.equal(g.paused, false); // 3/42 = 7.1%
  // careful mode lowers TODAY's limit only; the warm-up ramp ahead is unchanged
  assert.equal(quotaStatus().limit, 5);
  assert.equal(warmupPlan().careful, true); assert.equal(warmupPlan().plannedLimit, 15);
  assert.equal(warmupPlan(new Date(Date.now() + 3 * 86400_000)).limit, 15);
  for (let i = 0; i < 3; i++) add('bounced', 'hard');
  g = bounceGuard();
  assert.equal(g.mode, 'stopped'); assert.equal(g.why, 'rate'); assert.equal(g.paused, true); // 6/45 = 13%
  assert.ok(g.resumes && new Date(g.resumes) > new Date(), 'it says when it starts again');
  // the break lasts 2 days after the newest bounce, then careful mode carries on by itself
  assert.equal(bounceGuard(new Date(Date.now() + 46 * 3600_000)).mode, 'stopped');
  const after = bounceGuard(new Date(Date.now() + 49 * 3600_000));
  assert.equal(after.mode, 'careful'); assert.equal(after.paused, false);
  assert.ok(Math.abs(new Date(g.resumes) - (Date.now() - 3600_000 + 2 * 86400_000)) < 120_000, 'resumes = 2 days after the newest bounce');
  // after the bad week has passed it is still careful (the last 30 new emails still show it), never stuck
  const later = bounceGuard(new Date(Date.now() + 7 * 86400_000 + 3 * 3600_000));
  assert.equal(later.mode, 'careful'); assert.match(later.window, /last 30/);
  // sending less in careful mode does not make the same bounces weigh more: a quiet week of a few emails
  // with old bounces in it is judged on the last 30, and only a NEW bounce can bring a break
  q.run('DELETE FROM messages');
  const day = 86400_000;
  for (let i = 0; i < 36; i++) add('sent', null, 9 * day);
  add('bounced', 'hard', 5 * day); add('bounced', 'hard', 4 * day); add('bounced', 'hard', 3 * day);
  for (let i = 0; i < 24; i++) add('sent', null, 2 * day - i * 3600_000);
  g = bounceGuard(); // the last 7 days: 3 of 27 = 11.1%, but no bounce in 2 days: careful, not stopped
  assert.equal(g.mode, 'careful'); assert.equal(g.window, 'last 30 new emails'); assert.equal(g.bounced, 3);
  // 2 refusals as spam in a week stop sending, even with few bounces otherwise
  q.run('DELETE FROM messages');
  for (let i = 0; i < 10; i++) add('sent');
  add('bounced', 'blocked'); add('bounced', 'blocked');
  g = bounceGuard();
  assert.equal(g.mode, 'stopped'); assert.equal(g.why, 'spam');
  setSetting('bounce_guard_enabled', '0');
  assert.equal(bounceGuard().mode, 'normal');
  setSetting('bounce_guard_enabled', '1');
  q.run('DELETE FROM messages');
  assert.equal(bounceGuard().mode, 'normal');
});

// ---------------------------------------------------------------- 5. right before sending
test('before sending: a typo, a dead mail server or a domain that is gone cancels the email; the lead leaves READY', async () => {
  const cases = [['infol@typo-example.com', 'typo-example.com', 'inbox_typo'], ['info@shop-deadmx.com', 'shop-deadmx.com', 'mx_dead'], ['info@old-gonedomain.com', 'old-gonedomain.com', 'domain_gone'], ['info@quiet-nullmx.com', 'quiet-nullmx.com', 'null_mx']];
  for (const [email, domain, check] of cases) {
    const cid = company({ domain, email });
    const id = message(cid);
    const r = await preSendCheck(msg(id));
    assert.equal(r.ok, false, email); assert.equal(r.action, 'cancel', email); assert.equal(r.check, check, email);
    applyCheck(msg(id), r, 'scheduler');
    assert.equal(msg(id).status, 'cancelled'); assert.match(msg(id).status_reason, /^Email check: /);
    assert.notEqual(co(cid).status, 'READY', email);
    assert.ok(q.get("SELECT 1 FROM activity WHERE action = 'email_check' AND company_id = :c", { c: cid }));
  }
  assert.equal(co(q.get("SELECT id FROM companies WHERE domain = 'shop-deadmx.com'").id).mx_state, 'mx_dead');
  // a good address passes and its provider is remembered
  const ok = company({ domain: 'fine-m365.com', email: 'hello@fine-m365.com' });
  const r = await preSendCheck(msg(message(ok)));
  assert.equal(r.ok, true); assert.equal(co(ok).mx_provider, 'Microsoft 365');
  // answers to replies are never checked (they wrote to us)
  assert.equal((await preSendCheck({ ...msg(message(ok)), kind: 'reply', to_email: 'x@x-deadmx.com' })).ok, true);
});

test('before sending: a DNS hiccup holds the email (the next one goes first); 3 in a row cancel it; no internet waits', async () => {
  q.run("UPDATE messages SET status = 'cancelled' WHERE status = 'approved'");
  const slow = company({ domain: 'slow-dnsdown.com', email: 'info@slow-dnsdown.com' });
  const good = company({ domain: 'good-example.com', email: 'info@good-example.com' });
  const a = message(slow); const b = message(good);
  assert.equal(nextToSend(), a);
  let r = await preSendCheck(msg(a));
  assert.equal(r.action, 'hold'); assert.equal(r.minutes, 60);
  applyCheck(msg(a), r, 'scheduler');
  assert.equal(msg(a).status, 'approved'); assert.ok(msg(a).send_after > new Date().toISOString());
  assert.equal(nextToSend(), b, 'a held email lets the next one go first');
  r = await preSendCheck(msg(a)); assert.equal(r.action, 'hold');
  r = await preSendCheck(msg(a)); assert.equal(r.action, 'cancel'); assert.equal(r.check, 'mx_unknown');
  applyCheck(msg(a), r, 'scheduler');
  assert.equal(msg(a).status, 'cancelled'); assert.equal(co(slow).mx_state, 'unknown');
  // no internet at all: wait 10 minutes, nothing is counted against the lead
  setSetting('dns_mock_offline', '1');
  const c = message(company({ domain: 'other-dnsdown.com', email: 'info@other-dnsdown.com' }));
  r = await preSendCheck(msg(c));
  assert.equal(r.action, 'hold'); assert.equal(r.minutes, 10); assert.equal(r.check, 'network'); assert.equal(msg(c).check_fails, 0);
  setSetting('dns_mock_offline', '');
  // follow-ups wait the same way
  const fcid = company({ status: 'SENT', domain: 'fu-example.com', email: 'info@fu-example.com' });
  const f1 = message(fcid, 'follow_up');
  q.run('UPDATE messages SET send_after = :t WHERE id = :id', { t: new Date(Date.now() + 3600_000).toISOString(), id: f1 });
  assert.equal(nextFollowup(), null);
  q.run('UPDATE messages SET send_after = NULL WHERE id = :id', { id: f1 });
  assert.equal(nextFollowup(), f1);
});

test('new emails: the address must still be on their website; careful mode wants it confirmed today', async () => {
  let html = '<p>Write to us: info@site-example.com</p>';
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(req.url === '/robots.txt' ? '' : html); });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${srv.address().port}/contact`;
  try {
    const old = new Date(Date.now() - 60 * 86400_000).toISOString();
    const cid = company({ domain: 'site-example.com', email: 'info@site-example.com', ev: 'official_website', src: url, conf: 1, checked: old });
    // last seen 60 days ago: read again, still there
    assert.equal(await stillPublished(co(cid), { maxAgeDays: 30 }), 'confirmed');
    assert.ok(co(cid).email_checked_at > old);
    // seen today: no need to read it again, even in careful mode
    assert.equal(await stillPublished(co(cid), { maxAgeDays: 1 }), 'fresh');
    // the address is gone from their page: the email is cancelled and research looks for the new one
    q.run('UPDATE companies SET email_checked_at = :t WHERE id = :id', { t: old, id: cid });
    html = '<p>New address: hello@site-example.com</p>';
    const id = message(cid);
    const r = await preSendCheck(msg(id));
    assert.equal(r.action, 'cancel'); assert.equal(r.check, 'not_published');
    applyCheck(msg(id), r, 'scheduler');
    assert.equal(co(cid).email_source_confirmed, 0); assert.notEqual(co(cid).status, 'READY');
    // careful mode: an address that is not from their own website waits (tried again tomorrow)
    const list = company({ domain: 'list-example.com', email: 'info@list-example.com', ev: 'imported_list' });
    const lm = message(list);
    assert.equal((await preSendCheck(msg(lm))).ok, true, 'normal mode sends it');
    const cr = await preSendCheck(msg(lm), { careful: true });
    assert.equal(cr.action, 'hold'); assert.equal(cr.minutes, 24 * 60); assert.equal(cr.check, 'careful');
  } finally { srv.close(); }
});

// ---------------------------------------------------------------- 6. every ready lead, in the background
test('background check: ready leads with a dead mail server or a typo go back to research; their queued emails are cancelled', async () => {
  q.run("UPDATE companies SET status = 'EXCLUDED' WHERE status = 'READY'");
  const ok = company({ domain: 'alive-example.com', email: 'info@alive-example.com' });
  const dead = company({ domain: 'closed-deadmx.com', email: 'info@closed-deadmx.com' });
  const typo = company({ domain: 'typo2-example.com', email: 'infol@typo2-example.com' });
  const unsure = company({ domain: 'wobbly-dnsdown.com', email: 'info@wobbly-dnsdown.com' });
  const queued = message(dead);
  const r = await recheckLeads();
  assert.equal(r.checked, 4); assert.equal(r.dead, 1); assert.equal(r.typos, 1); assert.equal(r.unknown, 1); assert.equal(r.cancelled, 1);
  assert.equal(co(ok).status, 'READY'); assert.equal(co(ok).mx_state, 'ok');
  assert.notEqual(co(dead).status, 'READY'); assert.equal(co(dead).mx_state, 'mx_dead');
  assert.notEqual(co(typo).status, 'READY');
  assert.equal(co(unsure).status, 'READY', 'a DNS hiccup changes nothing');
  assert.equal(msg(queued).status, 'cancelled');
  assert.match(r.summary, /4 ready lead/);
});
