import {test, expect} from '@playwright/test';

const inDays = n => { const d = new Date(Date.now() + n * 864e5); d.setHours(19, 0, 0, 0); const p = x => String(x).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T19:00`; };

test.beforeEach(async ({page}) => {
  await page.addInitScript(() => {
    localStorage.setItem('lebo-welcome-hidden', '1');
    // Old "everything on" layer settings must not bring markers back.
    localStorage.setItem('lebo-layers-v2', JSON.stringify({sidewalk: true, hoods: true, bus: true, town: true, 'sec-parks': true}));
    window.__shared = null;
    Object.defineProperty(navigator, 'share', {configurable: true, value: async d => { window.__shared = d; }});
  });
});

async function signIn(page) {
  await page.locator('#acctBtn').click();
  await page.locator('#devName').fill('admin');
  await page.locator('#devGo').click();
  await expect(page.locator('#acctFace')).not.toHaveText('Sign in');
  const later = page.locator('[data-ob-later]').first();
  if (await later.isVisible()) await later.click();
  for (const close of await page.locator('.modal:not([hidden]) [data-close]').all()) if (await close.isVisible()) await close.click();
}

async function postPlan(page, {title, address}) {
  await page.locator('#newPost').click();
  await page.locator('#composer button:has(b)').filter({hasText: /later/i}).first().click();
  await page.locator('#pfTitle').fill(title);
  await page.locator('#pfStart').fill(inDays(3));
  await page.getByRole('button', {name: /Next: where/}).click();
  await page.locator('#pfPlace').pressSequentially(address);
  await page.locator('#pfPlaceRes button').first().click();
  await page.locator('#cmpNext2').click();
  await page.locator('[data-vis="public"]').click();
  await page.getByRole('button', {name: /^Post plan$/}).click();
  await expect(page.locator('#planDetailModal')).toBeVisible();
  await expect(page.locator('#planDetailTitle')).toHaveText(title);
}

test('opens on Happening with a clean map and no layer controls', async ({page}) => {
  await page.goto('/');
  await expect(page.locator('#app')).toHaveAttribute('data-screen', 'happening');
  await expect(page.locator('#pane-happening')).toBeVisible();
  await expect(page.locator('.tab').first()).toContainText('Happening');
  await expect(page.locator('#key')).toBeHidden();
});

test('a dad can post a plan at a home address and share it', async ({page}) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Needs the local test sign-in, which deployed sites disable.');
  await page.goto('/');
  await signIn(page);
  await postPlan(page, {title: 'Poker night', address: '710 Washington'});
  await expect(page.locator('#planDetailBody')).toContainText('710 Washington');
  await page.locator('#planDetailActions button', {hasText: /^Share$/}).click();
  const shared = await page.evaluate(() => window.__shared);
  expect(shared.title).toBe('Poker night');
  expect(shared.url).toMatch(/#go=/);
});

test('a shared plan link asks a signed-out visitor to sign in', async ({page}) => {
  await page.goto('/#go=' + encodeURIComponent(JSON.stringify({post: 1})));
  await expect(page.locator('#authModal')).toBeVisible();
});
