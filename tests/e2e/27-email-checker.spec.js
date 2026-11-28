import { test, expect } from '@playwright/test';
import { api, ensureCompliance, createReadyCompany } from './helpers.js';

// The email checker: addresses that would bounce are never sent, bounces are told apart (only real ones count),
// and the bounce guard slows down (careful mode) before it stops.
test.describe.serial('Email checker and bounce protection', () => {
  test.beforeAll(async ({ request }) => {
    await ensureCompliance(request);
    await api(request, 'PUT', '/settings', {
      daily_send_limit: '200', warmup_enabled: '0', send_days: '0,1,2,3,4,5,6', send_window_start: '0', send_window_end: '24',
      min_minutes_between_sends: '0', max_minutes_between_sends: '0', send_spread: '0', auto_send_enabled: '1', mail_transport: 'capture',
    });
  });
  test.afterAll(async ({ request }) => {
    await api(request, 'POST', '/test/dns-mock', { overrides: {} });
    await api(request, 'PUT', '/settings', { daily_send_limit: '10', warmup_enabled: '1', auto_send_enabled: '0', bounce_guard_percent: '5', bounce_careful_daily: '5' });
  });

  test('research: a lead whose mail server no longer exists, or whose address has a typo, never becomes READY', async ({ page, request }) => {
    const dead = await createReadyCompany(request, 'Closed Mail Co', { domain: 'closed-deadmx.com', fit_score: 9 });
    expect(dead.status).toBe('HOLD_VERIFY');
    const d = await api(request, 'GET', `/companies/${dead.id}`);
    expect(d.evaluation.clearance.find((c) => c.key === 'mx').detail).toBe('Its mail server no longer exists (a closed email account)');
    expect(d.company.mx_state).toBe('mx_dead');
    const typo = await createReadyCompany(request, 'Typo Mail Co', { domain: 'typo-mail-co.com', contact_email: 'infol@typo-mail-co.com', fit_score: 9 });
    expect(typo.status).toBe('HOLD_VERIFY');
    const t = await api(request, 'GET', `/companies/${typo.id}`);
    expect(t.evaluation.clearance.find((c) => c.key === 'email_quality').detail).toContain('looks like a typo of "info@"');
    await page.goto(`/#/company/${typo.id}`);
    await expect(page.getByText('looks like a typo of "info@"').first()).toBeVisible();
  });

  test('right before sending: a mail server that died after approval cancels the email, and the next one goes', async ({ page, request }) => {
    const queued = (await api(request, 'GET', '/outreach/messages')).filter((x) => x.status === 'approved').map((x) => x.id);
    if (queued.length) await api(request, 'POST', '/outreach/cancel', { ids: queued });
    const one = await createReadyCompany(request, 'Checker One', { fit_score: 9 });
    const two = await createReadyCompany(request, 'Checker Two', { fit_score: 9 });
    const d = await api(request, 'POST', '/outreach/drafts', { companyIds: [one.id, two.id] });
    await api(request, 'POST', '/outreach/approve', { ids: d.ids });
    // Checker One's Microsoft 365 account is closed after the email was approved
    await api(request, 'POST', '/test/dns-mock', { overrides: { [one.domain]: 'mx_dead' } });
    const first = (await api(request, 'GET', '/outreach/messages')).find((m) => m.company_id === one.id && m.kind === 'intro');
    const r = await api(request, 'POST', '/test/send-tick');
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('Email check: The Microsoft 365 mail server listed for this domain no longer exists');
    const after = (await api(request, 'GET', `/companies/${one.id}`));
    expect(after.messages.find((m) => m.id === first.id).status).toBe('cancelled');
    expect(after.company.status).toBe('HOLD_VERIFY');
    // the next tick sends Checker Two
    const s = await api(request, 'POST', '/test/send-tick');
    expect(s.ok, s.reason).toBe(true);
    expect((await api(request, 'GET', '/test/captured')).some((m) => m.to === `hello@${two.domain}`)).toBe(true);
    // the outreach list says why it was not sent; the dashboard counts what the checker caught
    await page.goto('/#/outreach');
    await expect(page.getByText('Email check: The Microsoft 365 mail server listed for this domain no longer exists').first()).toBeVisible();
    await page.goto('/#/dashboard');
    await expect(page.getByTestId('checker-status')).toContainText('caught before sending this week');
  });

  test('bounces are told apart: a forwarding failure and a temporary problem are not counted', async ({ page, request }) => {
    const send = async (name) => {
      const c = await createReadyCompany(request, name, { fit_score: 9 });
      const d = await api(request, 'POST', '/outreach/drafts', { companyIds: [c.id] });
      await api(request, 'POST', '/outreach/approve', { ids: d.ids });
      expect((await api(request, 'POST', `/outreach/send/${d.ids[0]}`)).ok).toBe(true);
      return { c, m: (await api(request, 'GET', '/outreach/messages')).find((x) => x.id === d.ids[0]) };
    };
    const before = (await api(request, 'GET', '/mailcheck')).guard;
    const fwd = await send('Forwarding Cafe');
    await api(request, 'POST', '/test/inbound', { messageId: '<fwd-1@relay>', from: 'postmaster@forwarding-cafe.onmicrosoft.com', subject: `Undeliverable: ${fwd.m.subject}`, date: new Date().toISOString(), headers: '',
      text: `Your email couldn't be forwarded from ${fwd.m.to_email} to another email address.\nRemote server returned '550 5.7.520 Access denied, Your organization does not allow external forwarding.'\nFinal-Recipient: rfc822; ${fwd.m.to_email}` });
    const busy = await send('Busy Server Co');
    await api(request, 'POST', '/test/inbound', { messageId: '<busy-1@relay>', from: 'mailer-daemon@relay.example.net', subject: 'Undelivered Mail Returned to Sender', date: new Date().toISOString(), headers: '',
      text: `<${busy.m.to_email}>: host mx.busy-server-co.com refused to talk to me: 421 4.3.2 The maximum number of concurrent server connections has exceeded a limit\nFinal-Recipient: rfc822; ${busy.m.to_email}` });
    const g = (await api(request, 'GET', '/mailcheck')).guard;
    expect(g.bounced).toBe(before.bounced); // neither counts against your domain
    expect(g.notCounted).toBe(before.notCounted + 2);
    expect((await api(request, 'GET', `/companies/${fwd.c.id}`)).company.status).toBe('BOUNCED');
    const b = await api(request, 'GET', `/companies/${busy.c.id}`);
    expect(b.company.status).toBe('SENT'); // a temporary problem: nothing suppressed
    expect((await api(request, 'GET', `/suppressions?search=${busy.m.to_email}`)).length).toBe(0);
    await page.goto('/#/replies');
    await expect(page.getByTestId('reply-row').filter({ hasText: 'Forwarding Cafe' }).getByTestId('bounce-type')).toHaveText('Delivered, their forwarding failed · not counted');
    await expect(page.getByTestId('reply-row').filter({ hasText: 'Busy Server Co' }).getByTestId('bounce-type')).toHaveText('Temporary (mailbox full, server busy) · not counted');
  });

  test('careful mode: above the limit it slows to a few checked emails a day instead of stopping', async ({ page, request }) => {
    // Make sure enough new emails went out this week, with one real bounce, then set the limit just under the rate.
    let g = (await api(request, 'GET', '/mailcheck')).guard;
    for (let i = 0; g.sent < 22 && i < 25; i++) {
      const c = await createReadyCompany(request, `Volume Co ${i}`, { fit_score: 9 });
      const d = await api(request, 'POST', '/outreach/drafts', { companyIds: [c.id] });
      await api(request, 'POST', '/outreach/approve', { ids: d.ids });
      await api(request, 'POST', `/outreach/send/${d.ids[0]}`);
      g = (await api(request, 'GET', '/mailcheck')).guard;
    }
    if (!g.bounced) {
      const c = await createReadyCompany(request, 'Gone Mailbox Co', { fit_score: 9 });
      const d = await api(request, 'POST', '/outreach/drafts', { companyIds: [c.id] });
      await api(request, 'POST', '/outreach/approve', { ids: d.ids });
      await api(request, 'POST', `/outreach/send/${d.ids[0]}`);
      await api(request, 'POST', '/test/inbound', { messageId: '<gone-1@relay>', from: 'mailer-daemon@relay.example.net', subject: 'Undelivered Mail Returned to Sender', date: new Date().toISOString(), headers: '',
        text: `550 5.1.1 The email account that you tried to reach does not exist.\nFinal-Recipient: rfc822; hello@${c.domain}` });
      g = (await api(request, 'GET', '/mailcheck')).guard;
    }
    expect(g.sent).toBeGreaterThanOrEqual(20);
    expect(g.rate).toBeGreaterThan(0);
    await api(request, 'PUT', '/settings', { bounce_guard_percent: String(Math.round(g.rate * 0.7 * 100) / 100), bounce_careful_daily: '3' });
    g = (await api(request, 'GET', '/mailcheck')).guard;
    expect(g.mode).toBe('careful');
    expect(g.paused).toBe(false);
    const q = await api(request, 'GET', '/outreach/quota');
    expect(q.limit).toBe(3);
    await page.goto('/#/dashboard');
    await expect(page.getByTestId('guard-status')).toContainText('Careful mode');
    await expect(page.getByTestId('guard-status')).toContainText('Today at most 3 new emails');
    await expect(page.getByTestId('deliverability')).toContainText('Careful mode');
    const auto = await api(request, 'GET', '/automation');
    expect(auto.rows.find((r) => r.key === 'sending').reason).toContain('Careful mode:');
    // settings explain it and can run the full check of every ready lead
    await page.goto('/#/settings?tab=schedule');
    await expect(page.getByTestId('checker-settings')).toContainText('Only real bounces count');
    await expect(page.getByTestId('f-bounce_careful_daily')).toHaveValue('3');
    await page.getByTestId('run-mailcheck').click();
    await expect(page.getByTestId('mailcheck-res')).toContainText(/Checking now|Last check/);
    await expect.poll(async () => (await api(request, 'GET', '/mailcheck')).last?.checked ?? -1, { timeout: 20_000 }).toBeGreaterThan(0);
    await api(request, 'PUT', '/settings', { bounce_guard_percent: '5', bounce_careful_daily: '5' });
  });
});
