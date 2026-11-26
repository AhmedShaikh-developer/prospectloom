import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

process.env.DB_PATH = path.join(os.tmpdir(), `ll-unit-split-${process.pid}.db`);
process.env.APP_MODE = 'test';
process.env.ENV_FILE = '/nonexistent';

const { q } = await import('../../src/db/index.js');
const { setSetting } = await import('../../src/lib/settings.js');
const { b2cShare, segmentPlan, nextToSend, generateDrafts, runAutopilot } = await import('../../src/services/outreach.js');

const settings = {
  daily_send_limit: '4', warmup_enabled: '0', send_timezone: 'UTC', send_days: '0,1,2,3,4,5,6',
  segment_split_enabled: '1', segment_b2c_percent: '50', ai_writing: '0', followup_enabled: '0', autopilot_review: '1',
};
for (const [k, v] of Object.entries(settings)) setSetting(k, v);

let n = 0;
function company(offer, fit = 8) {
  n++;
  const domain = `${offer.toLowerCase()}-lead-${n}.com`;
  const r = q.run(`INSERT INTO companies (name, domain, website, offer, status, contact_email, fit_score) VALUES (:name, :domain, :web, :offer, 'READY', :email, :fit)`,
    { name: `${offer} Lead ${n}`, domain, web: `https://${domain}`, offer, email: `hello@${domain}`, fit });
  return Number(r.lastInsertRowid);
}
const offerOf = (id) => q.get('SELECT c.offer FROM messages m JOIN companies c ON c.id = m.company_id WHERE m.id = :id', { id }).offer;
const markSent = (id) => q.run("UPDATE messages SET status = 'sent', sent_at = :now WHERE id = :id", { now: new Date().toISOString(), id });

test('the daily limit is shared: 15 at 50% gives 8 and 7, alternating, and every share adds up over time', () => {
  assert.deepEqual([0, 1, 2, 3].map((d) => b2cShare(15, 50, d)), [7, 8, 7, 8]);
  for (const [limit, pct, days] of [[15, 50, 2], [15, 40, 5], [10, 33, 100], [7, 25, 4]]) {
    const total = Array.from({ length: days }, (_, d) => b2cShare(limit, pct, 20_000 + d)).reduce((a, b) => a + b, 0);
    assert.equal(total, Math.round((limit * pct * days) / 100), `${limit} a day at ${pct}% over ${days} days`);
  }
  assert.equal(b2cShare(15, 0, 3), 0);
  assert.equal(b2cShare(15, 100, 3), 15);
  assert.equal(b2cShare(15, 140, 3), 15, 'more than 100% means all B2C');
});

test('autopilot writes each side its own share; offer C counts as B2C, offers A and B as B2B', async () => {
  ['A', 'A', 'B', 'C', 'C', 'C'].forEach((o) => company(o));
  company('C', 10); // the best-scoring lead overall is B2C: it must not take a B2B place
  const sp = segmentPlan();
  assert.equal(sp.enabled, true);
  assert.equal(sp.b2b.quota + sp.b2c.quota, 4);
  assert.equal(sp.b2c.quota, 2);

  const only = generateDrafts({ limit: 10, segment: 'b2c' });
  assert.equal(only.created, 4);
  assert.ok(only.ids.every((id) => offerOf(id) === 'C'));
  q.run('DELETE FROM messages');

  const out = await runAutopilot();
  assert.equal(out.drafted, 4);
  const made = q.all("SELECT c.offer FROM messages m JOIN companies c ON c.id = m.company_id WHERE m.kind = 'intro'").map((r) => r.offer);
  assert.equal(made.filter((o) => o === 'C').length, 2, 'two B2C');
  assert.equal(made.filter((o) => o !== 'C').length, 2, 'two B2B');
});

test('sending takes turns between B2B and B2C and stops each side at its share', () => {
  q.run('DELETE FROM messages');
  const ids = q.all("SELECT id, offer FROM companies").map((c, i) => {
    const r = q.run(`INSERT INTO messages (company_id, kind, to_email, subject, body, status, approved_at) VALUES (:cid, 'intro', 'x@y.com', 's', 'b', 'approved', :at)`,
      { cid: c.id, at: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString() });
    return Number(r.lastInsertRowid);
  });
  assert.equal(ids.length, 7);
  // All three B2B emails were approved before the B2C ones, yet the sides alternate.
  const order = [];
  for (let i = 0; i < 4; i++) { const id = nextToSend(); order.push(offerOf(id) === 'C' ? 'b2c' : 'b2b'); markSent(id); }
  assert.deepEqual(order, ['b2b', 'b2c', 'b2b', 'b2c']);
  assert.equal(nextToSend(), null, 'both shares are sent; the remaining approved emails wait for tomorrow');
  const sp = segmentPlan();
  assert.deepEqual([sp.b2b.sent, sp.b2c.sent, sp.b2b.left, sp.b2c.left], [2, 2, 0, 0]);

  setSetting('segment_split_enabled', '0');
  assert.equal(segmentPlan().enabled, false);
  setSetting('daily_send_limit', '10');
  assert.equal(offerOf(nextToSend()), 'B', 'without the split: simply the oldest approved email');
  setSetting('daily_send_limit', '4');
  setSetting('segment_split_enabled', '1');
});

test('a side with no ready lead left gives its room to the other, so the day still reaches the limit', () => {
  q.run('DELETE FROM messages');
  q.run("UPDATE companies SET status = 'EXCLUDED' WHERE offer = 'C'");
  let sp = segmentPlan();
  assert.equal(sp.shifted, 'b2c');
  assert.equal(sp.b2b.quota, 4);
  assert.equal(sp.b2c.quota, 0);
  // Both sides empty: nothing moves.
  q.run("UPDATE companies SET status = 'EXCLUDED'");
  sp = segmentPlan();
  assert.equal(sp.shifted, null);
  assert.equal(sp.b2b.quota + sp.b2c.quota, 4);
  q.run("UPDATE companies SET status = 'READY'");
  assert.equal(segmentPlan().shifted, null);
});
