import {test, expect} from '@playwright/test';

const inDays = n => { const d = new Date(Date.now() + n * 864e5); d.setHours(19, 0, 0, 0); const p = x => String(x).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T19:00`; };

test.beforeEach(async ({page}) => {
  await page.addInitScript(() => {
    localStorage.setItem('lebo-welcome-hidden', '1');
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
  await expect(page.locator('#pinConfirm')).toContainText('exact location');
  await page.locator('#pinConsent').check();
  await page.getByRole('button', {name: /^Post plan$/}).click();
  await expect(page.locator('#planDetailModal')).toBeVisible();
  await expect(page.locator('#planDetailTitle')).toHaveText(title);
}

test('opens on Home with a clean map and streamlined Map tab showing Shops & local places', async ({page}) => {
  await page.goto('/');
  await expect(page.locator('#app')).toHaveAttribute('data-screen', 'happening', {timeout: 20_000});
  await expect(page.locator('#loading')).toBeHidden({timeout: 20_000});
  await expect(page.locator('#pane-happening')).toBeVisible();
  await expect(page.locator('.tab').first()).toContainText('Home');
  await expect(page.locator('#key')).toBeHidden();
  await expect(page.locator('#hpCalendar')).toHaveCount(0);
  await expect(page.locator('#neighborHub')).toHaveCount(0);

  await page.locator('[data-tab="explore"]').click();
  await expect(page.locator('#pane-explore')).toBeVisible();
  await expect(page.locator('#placesSec h2')).toHaveText('Shops & local places');
  await expect(page.locator('#placeCats .pcat').first()).toContainText('All places', {timeout: 15_000});
  await expect(page.locator('#placeList .pl').first()).toBeVisible({timeout: 15_000});
  await expect(page.locator('#walkTools')).toHaveCount(0);

  const sup = await page.request.get('/support');
  expect(sup.status()).toBe(200);
  expect(await sup.text()).toContain('emersonmccuin@gmail.com');
  const priv = await page.request.get('/privacy');
  expect(priv.status()).toBe(200);
  expect(await priv.text()).toContain('Sign in with Apple');
});

test('a dad can post a plan at a home address and share it', async ({page}) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Needs the local test sign-in, which deployed sites disable.');
  await page.goto('/');
  await signIn(page);
  await postPlan(page, {title: 'Poker night', address: '710 Washington'});
  await expect(page.locator('#planDetailBody')).toContainText('710 Washington');
  await page.locator('#evLinks button', {hasText: /^Share link$/}).click();
  const shared = await page.evaluate(() => window.__shared);
  expect(shared.title).toBe('Poker night');
  expect(shared.text).not.toContain('710 Washington');
  expect(shared.url).toMatch(/#go=/);
});

test('a shared plan link asks a signed-out visitor to sign in', async ({page}) => {
  await page.goto('/#go=' + encodeURIComponent(JSON.stringify({post: 1})));
  await expect(page.locator('#authModal')).toBeVisible();
});

test('an invited dad gets through setup via address/map neighborhood picker and sees streamlined Profile', async ({page}) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Needs the local test sign-in, which deployed sites disable.');
  const headers = {'x-lebo': '1'};
  await page.request.post('/api/auth/dev', {headers, data: {name: 'admin'}});
  const {code} = await (await page.request.post('/api/invites', {headers, data: {}})).json();
  await page.context().clearCookies();
  await page.goto('/?invite=' + code);
  await expect(page.locator('#authTitle')).toHaveText('admin invited you to Lebo Dads');
  await page.locator('#devName').fill('newdad');
  await page.locator('#devGo').click();
  await expect(page.locator('[data-step="name"]')).toBeVisible();
  await page.locator('#obName').fill('Kevin M.');
  await page.locator('#obNameNext').click();
  await expect(page.locator('[data-step="local"]')).toBeVisible();
  await expect(page.locator('[data-step="local"] h2')).toHaveText('My neighborhoods');
  await expect(page.locator('#obDisc')).toBeChecked();

  // Look up home neighborhood by street address (address is cleared immediately)
  await page.locator('#obHoodAddr').pressSequentially('710 Washington');
  await page.locator('#obHoodRes button').first().click();
  await expect(page.locator('#obNeighborhoodName')).toContainText('✓');
  await expect(page.locator('#obHoodAddr')).toHaveValue('');
  const neighborhood = await page.locator('#obNeighborhoodName').textContent();

  await page.locator('#obDisc').uncheck();
  // Map selection frames only Mt. Lebanon full-screen without bottom sheet or surrounding map
  await page.locator('#obChooseNeighborhood').click();
  await expect(page.locator('#authModal')).toBeHidden();
  await expect(page.locator('#app')).toHaveAttribute('data-hood-pick', 'true');
  await expect(page.locator('#sheet')).toBeHidden();
  await expect(page.locator('#dropHint')).toBeVisible();
  await page.locator('#dropCancel').click();
  await expect(page.locator('#app')).not.toHaveAttribute('data-hood-pick', 'true');
  await expect(page.locator('[data-step="local"]')).toBeVisible();
  await expect(page.locator('#obNeighborhoodName')).toHaveText(neighborhood);
  await expect(page.locator('#obDisc')).not.toBeChecked();
  await page.locator('#obDisc').check();

  await page.locator('#obChooseNeighborhood').click();
  await page.waitForTimeout(350);
  await page.locator('#map').click({position: {x: 240, y: 450}});
  await expect(page.locator('[data-step="local"]')).toBeVisible();
  await expect(page.locator('#obNeighborhoodName')).toContainText('✓');
  const selectedNeighborhood = (await page.locator('#obNeighborhoodName').textContent()).replace(/^✓\s*/, '');

  // Add a distinct Other neighborhood of interest by address lookup
  const secondQuery = selectedNeighborhood.includes('Willow') || selectedNeighborhood.includes('Beverly') ? '710 Washington' : '300 Beverly';
  await page.locator('#obOtherAddr').pressSequentially(secondQuery);
  await page.locator('#obOtherRes button').first().click();
  await expect(page.locator('#obOtherList button')).toHaveCount(1);
  const followed = (await page.locator('#obOtherList button').first().textContent()).replace(/\s*×$/, '');

  await page.locator('#obLocalNext').click();
  await expect(page.locator('[data-step="local"]')).toBeHidden();
  await expect(page.locator('#authModal')).toBeHidden();
  await expect(page.locator('#gsHello')).toContainText('You and admin are friends');

  // Streamlined Home filters
  await expect(page.locator('#hpDads')).toBeVisible();
  await expect(page.locator('#hpFriends')).toBeVisible();
  await expect(page.locator('#hpHoods')).toBeVisible();

  const {me} = await (await page.request.get('/api/me', {headers})).json();
  expect(me).toMatchObject({name: 'Kevin M.', discoverable: true, onboarded: true});
  expect(me.primaryHood).toBe(selectedNeighborhood);
  expect(me.alsoHoods).toContain(followed);

  // Streamlined Profile: address / Choose on map only, no Household or Home address cards
  await page.locator('[data-tab="you"]').click();
  await expect(page.locator('#profileHomeValue')).toContainText(selectedNeighborhood);
  await expect(page.locator('#profileOtherList')).toContainText(followed);
  await expect(page.locator('#profileChooseHomeMap')).toBeVisible();
  await expect(page.locator('#profileChooseOtherMap')).toBeVisible();
  await expect(page.locator('#hhInvite')).toHaveCount(0);
  await expect(page.locator('#homeEdit')).toHaveCount(0);

  await page.locator('[data-tab=friends]').click();
  await page.locator('#dadsFriends').click();
  await page.locator('#friendSearch').fill('admin');
  await expect(page.locator('#frList')).toContainText('Message');
});

test('a new dad opening the app directly (like TestFlight) can paste an invite code or link on Sign-In', async ({page}) => {
  test.skip(!!process.env.E2E_BASE_URL, 'Needs the local test sign-in, which deployed sites disable.');
  const headers = {'x-lebo': '1'};
  await page.request.post('/api/auth/dev', {headers, data: {name: 'admin'}});
  const {code} = await (await page.request.post('/api/invites', {headers, data: {}})).json();
  await page.context().clearCookies();

  await page.goto('/');
  await expect(page.locator('#app')).toHaveAttribute('data-screen', 'happening', {timeout: 20_000});
  await page.locator('#acctBtn').click();
  await expect(page.locator('#authModal')).toBeVisible();
  await page.locator('#inviteCodeIn').fill(`Join me! Invite code for the iPhone app: ${code}`);
  await expect(page.locator('#authTitle')).toHaveText('admin invited you to Lebo Dads');
  await expect(page.locator('#inviteCodeStatus')).toContainText('verified');

  await page.locator('#devName').fill('adamflango');
  await page.locator('#devGo').click();
  await expect(page.locator('[data-step="name"]')).toBeVisible();
});
