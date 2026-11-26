import { test, expect } from '@playwright/test';
import { api, ensureCompliance, expectToast } from './helpers.js';

// Each day's emails shared between B2B (offers A and B) and B2C (offer C), set on the schedule tab.
test.describe.serial('B2B and B2C split', () => {
  test.beforeAll(async ({ request }) => {
    await ensureCompliance(request);
    await api(request, 'PUT', '/settings', { daily_send_limit: '15', warmup_enabled: '0', segment_split_enabled: '0', segment_b2c_percent: '50' });
  });
  test.afterAll(async ({ request }) => {
    await api(request, 'PUT', '/settings', { segment_split_enabled: '0', segment_b2c_percent: '50', warmup_enabled: '1', daily_send_limit: '10' });
  });

  test('settings: turning the split on explains how 15 a day is shared', async ({ page, request }) => {
    await page.goto('/#/settings?tab=schedule');
    const preview = page.getByTestId('split-preview');
    await expect(preview).toContainText('Off: emails go out in the order they were approved');
    await page.getByTestId('f-segment_split_enabled').check();
    await expect(preview).toContainText('At 15 a day: 8 B2B + 7 B2C one day, 7 + 8 the next');
    await expect(preview).toContainText('Only new emails are shared; follow-ups have their own daily limit');
    await page.getByTestId('f-segment_b2c_percent').fill('40');
    await expect(preview).toContainText('At 15 a day: 9 B2B + 6 B2C every day');
    await page.getByTestId('f-segment_b2c_percent').fill('50');
    await page.getByTestId('save-settings').click();
    await expectToast(page, 'Settings saved');
    const s = await api(request, 'GET', '/settings');
    expect(s.segment_split_enabled).toBe('1');
    expect(s.segment_b2c_percent).toBe('50');
  });

  test('dashboard shows each side\'s share for today, and nothing when the split is off', async ({ page, request }) => {
    const t = await api(request, 'GET', '/outreach/quota');
    expect(t.split.enabled).toBe(true);
    expect(t.split.b2b.quota + t.split.b2c.quota).toBe(t.limit);
    if (!t.split.shifted) expect([7, 8]).toContain(t.split.b2c.quota);
    await page.goto('/#/dashboard');
    await expect(page.getByTestId('split-status')).toContainText(/Shared today: B2B \d+ of \d+ · B2C \d+ of \d+, taking turns/);

    await api(request, 'PUT', '/settings', { segment_split_enabled: '0' });
    expect((await api(request, 'GET', '/outreach/quota')).split.enabled).toBe(false);
    await page.reload();
    await expect(page.getByTestId('send-plan')).toBeVisible();
    await expect(page.getByTestId('split-status')).toHaveCount(0);
  });
});
