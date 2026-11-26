import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

process.env.DB_PATH = path.join(os.tmpdir(), `ll-unit-followups-${process.pid}.db`);
process.env.APP_MODE = 'test';
process.env.ENV_FILE = '/nonexistent';

const { q } = await import('../../src/db/index.js');
const { setSetting } = await import('../../src/lib/settings.js');
const { sentToday, quotaStatus, followupQuota, sendOne, nextFollowup, nextToSend, segmentPlan } = await import('../../src/services/outreach.js');

for (const [k, v] of Object.entries({ daily_send_limit: '2', warmup_enabled: '0', send_timezone: 'UTC', followup_daily_limit: '2', segment_split_enabled: '1', segment_b2c_percent: '50' })) setSetting(k, v);

let n = 0;
function company(offer = 'A') {
  n++;
  return Number(q.run("INSERT INTO companies (name, domain, offer, status, contact_email) VALUES (:name, :domain, :offer, 'SENT', :email)",
    { name: `Lead ${n}`, domain: `lead-${n}.com`, offer, email: `hello@lead-${n}.com` }).lastInsertRowid);
}
function message(cid, kind, status, extra = {}) {
  return Number(q.run(`INSERT INTO messages (company_id, kind, to_email, subject, body, status, sent_at, approved_at) VALUES (:cid, :kind, 'x@y.com', 's', 'b', :status, :sent, :appr)`,
    { cid, kind, status, sent: status === 'sent' ? new Date().toISOString() : null, appr: status === 'approved' ? new Date().toISOString() : null, ...extra }).lastInsertRowid);
}

test('the daily limit counts new emails only: follow-ups and answers to replies are separate', () => {
  const a = company('A'); const b = company('C');
  message(a, 'intro', 'sent');
  message(a, 'follow_up', 'sent');
  message(b, 'follow_up', 'sent');
  message(b, 'reply', 'sent');
  assert.equal(sentToday(), 1, 'one new email');
  assert.equal(sentToday(new Date(), 'follow_up'), 2);
  assert.deepEqual(quotaStatus(), { limit: 2, sent: 1, remaining: 1 });
  const fq = followupQuota();
  assert.deepEqual([fq.limit, fq.sent, fq.remaining], [2, 2, 0]);
  // the B2B/B2C split shares only the new emails
  const sp = segmentPlan();
  assert.equal(sp.b2b.sent + sp.b2c.sent, 1);
});

test('each kind stops at its own limit, and a full follow-up day never blocks a new email', async () => {
  const c = company('A');
  const fu = message(c, 'follow_up', 'approved');
  const r = await sendOne(fu);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'Daily follow-up limit reached (2)');
  assert.equal(q.get('SELECT status FROM messages WHERE id = :id', { id: fu }).status, 'approved', 'it waits for tomorrow');

  const intro = message(company('A'), 'intro', 'approved');
  assert.equal(nextToSend(), intro, 'follow-ups are not picked as new emails');
  message(company('A'), 'intro', 'sent');
  const full = await sendOne(intro);
  assert.equal(full.reason, 'Daily limit reached (2)');
  assert.equal(followupQuota().remaining, 0);
  setSetting('followup_daily_limit', '3');
  assert.equal(followupQuota().remaining, 1, 'the follow-up limit is its own setting');
});

test('a follow-up pushed back by an out-of-office reply waits until they are back', () => {
  q.run("UPDATE messages SET status = 'cancelled' WHERE kind = 'follow_up' AND status = 'approved'");
  const c = company('A');
  const fu = message(c, 'follow_up', 'approved');
  q.run('UPDATE companies SET followup_after = :t WHERE id = :id', { t: new Date(Date.now() + 3 * 86400_000).toISOString(), id: c });
  assert.equal(nextFollowup(), null);
  assert.equal(followupQuota().waiting, 0);
  q.run('UPDATE companies SET followup_after = NULL WHERE id = :id', { id: c });
  assert.equal(nextFollowup(), fu);
  assert.equal(followupQuota().waiting, 1);
});
