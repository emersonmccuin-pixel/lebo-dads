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

test('opens on Home with a clean map and no layer controls', async ({page}) => {
  await page.goto('/');
  await expect(page.locator('#app')).toHaveAttribute('data-screen', 'happening');
  await expect(page.locator('#pane-happening')).toBeVisible();
  await expect(page.locator('.tab').first()).toContainText('Home');
  await expect(page.locator('#key')).toBeHidden();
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

test('an invited dad gets through setup in two short steps', async ({page}) => {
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
  await page.locator('#obLookup summary').click();
  await page.locator('#obHoodAddr').pressSequentially('710 Washington');
  await page.locator('#obHoodRes button').first().click();
  await expect(page.locator('#obNeighborhoodName')).toContainText('✓');
  const neighborhood = await page.locator('#obNeighborhoodName').textContent();
  await page.locator('#obDisc').uncheck();
  // Map selection starts directly, without a second neighborhood dialog.
  await page.locator('#obChooseNeighborhood').click();
  await expect(page.locator('#authModal')).toBeHidden();
  await expect(page.locator('#hoodChoiceModal')).toBeHidden();
  await expect(page.locator('#dropHint')).toBeVisible();
  await page.locator('#dropCancel').click();
  await expect(page.locator('[data-step="local"]')).toBeVisible();
  await expect(page.locator('#obNeighborhoodName')).toHaveText(neighborhood);
  await expect(page.locator('#obDisc')).not.toBeChecked();
  await page.locator('#obDisc').check();
  await page.locator('#obChooseNeighborhood').click();
  await page.waitForTimeout(700); // allow the map's camera animation to finish
  // The selected Uptown neighborhood is centered in the visible phone map.
  await page.locator('#map').click({position: {x: 195, y: 400}});
  await expect(page.locator('[data-step="local"]')).toBeVisible();
  await expect(page.locator('#hoodChoiceModal')).toBeHidden();
  await expect(page.locator('#obNeighborhoodName')).toContainText('✓');
  const selectedNeighborhood = (await page.locator('#obNeighborhoodName').textContent()).replace(/^✓\s*/, '');
  await expect(page.locator('#obHoodAddr')).toHaveValue('');
  const nearby = page.locator('#obAreas input').first();
  await nearby.check();
  const followed = await nearby.inputValue();
  await page.locator('#obLocalNext').click();
  await expect(page.locator('[data-step=alerts]')).toHaveCount(0);
  await expect(page.locator('[data-step="local"]')).toBeHidden();

  await expect(page.locator('#authModal')).toBeHidden();
  await expect(page.locator('#gsHello')).toContainText('You and admin are friends');
  const {me} = await (await page.request.get('/api/me', {headers})).json();
  expect(me).toMatchObject({name: 'Kevin M.', discoverable: true, onboarded: true});
  expect(me.alsoHoods.length).toBe(1);
  expect(me.primaryHood).toBe(selectedNeighborhood);
  expect(me.alsoHoods).toContain(followed);
  await page.locator('#localAsk').click();
  await expect(page.locator('#thPost')).toHaveText('Choose a neighborhood');
  await page.locator('#thHoodPick').selectOption(followed);
  await expect(page.locator('#thPost')).toHaveText('Post to '+followed);
  await page.locator('#thVis [data-v=friends]').click();
  await expect(page.locator('#thPost')).toHaveText('Post to friends only');
  await page.locator('#threadModal [data-close]').click();
  await page.locator('[data-tab=friends]').click();
  await page.locator('#dadsFriends').click();
  await page.locator('#friendSearch').fill('admin');
  await expect(page.locator('#frList')).toContainText('Message');
});
