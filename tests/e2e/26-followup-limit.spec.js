import { test, expect } from '@playwright/test';
import { api, ensureCompliance, createReadyCompany } from './helpers.js';

// New emails have the daily limit; follow-ups have their own; answers to replies are separate from both.
test.describe.serial('Follow-ups have their own daily limit', () => {
  test.beforeAll(async ({ request }) => {
    await ensureCompliance(request);
    await api(request, 'PUT', '/settings', {
      daily_send_limit: '200', warmup_enabled: '0', send_days: '0,1,2,3,4,5,6', send_window_start: '0', send_window_end: '24',
      min_minutes_between_sends: '0', max_minutes_between_sends: '0', send_spread: '0', auto_send_enabled: '1', mail_transport: 'capture', followup_after_days: '0',
    });
  });
  test.afterAll(async ({ request }) => {
    await api(request, 'PUT', '/settings', { daily_send_limit: '10', warmup_enabled: '1', auto_send_enabled: '0', followup_daily_limit: '10', followup_after_days: '4' });
  });

  test('a full day of new emails does not stop follow-ups, and follow-ups stop at their own limit', async ({ page, request }) => {
    const queued = (await api(request, 'GET', '/outreach/messages')).filter((x) => x.status === 'approved').map((x) => x.id);
    if (queued.length) await api(request, 'POST', '/outreach/cancel', { ids: queued });
    const one = await createReadyCompany(request, 'Followup One', { fit_score: 9 });
    const two = await createReadyCompany(request, 'Followup Two', { fit_score: 9 });
    const d = await api(request, 'POST', '/outreach/drafts', { companyIds: [one.id, two.id] });
    await api(request, 'POST', '/outreach/approve', { ids: d.ids });
    for (const id of d.ids) expect((await api(request, 'POST', `/outreach/send/${id}`)).ok).toBe(true);
    const fus = await api(request, 'POST', '/outreach/followups');
    const mine = (await api(request, 'GET', '/outreach/messages')).filter((m) => m.kind === 'follow_up' && m.status === 'draft' && [one.id, two.id].includes(m.company_id)).map((m) => m.id);
    expect(fus.created).toBeGreaterThanOrEqual(2);
    await api(request, 'POST', '/outreach/approve', { ids: mine });

    // Today's new emails are all sent; one more follow-up is allowed today
    const before = await api(request, 'GET', '/outreach/quota');
    await api(request, 'PUT', '/settings', { daily_send_limit: String(before.sent), followup_daily_limit: String(before.followups.sent + 1) });
    const t = await api(request, 'GET', '/outreach/quota');
    expect(t.remaining).toBe(0);
    expect(t.followups.remaining).toBe(1);
    expect(t.followups.waiting).toBeGreaterThanOrEqual(2);

    const sent = await api(request, 'POST', '/test/send-tick');
    expect(sent.ok, sent.reason).toBe(true);
    expect(sent.followup).toBe(true);
    const after = await api(request, 'GET', '/outreach/quota');
    expect(after.sent).toBe(before.sent); // the follow-up did not use a new-email place
    expect(after.followups.sent).toBe(before.followups.sent + 1);

    // The follow-up limit is reached: the next one waits for tomorrow, by the scheduler and by hand
    const wait = await api(request, 'POST', '/test/send-tick');
    expect(wait.skipped).toBe('daily limit reached');
    expect(wait.followups).toBe('follow-up limit reached');
    const left = (await api(request, 'GET', '/outreach/messages')).find((m) => mine.includes(m.id) && m.status === 'approved');
    const manual = await api(request, 'POST', `/outreach/send/${left.id}`);
    expect(manual.ok).toBe(false);
    expect(manual.reason).toContain('Daily follow-up limit reached');

    await page.goto('/#/dashboard');
    await expect(page.getByTestId('followup-status')).toContainText(`Follow-ups, separate from the ${before.sent}: ${after.followups.sent} of up to ${after.followups.sent} today`);
    await page.goto('/#/settings?tab=schedule');
    await expect(page.getByTestId('f-followup_daily_limit')).toHaveValue(String(after.followups.sent));
    await expect(page.getByText('New emails per day (warm-up starting level; follow-ups and answers are separate)')).toBeVisible();
  });
});
