import {test,expect} from '@playwright/test';

test('Android signup separates joining, opting in and installing, even on narrow phones', async ({page})=>{
  await page.setViewportSize({width:320,height:700});
  await page.goto('/beta#android');
  const steps=page.locator('#google .steps section a.action');
  await expect(steps).toHaveText(['Join the tester group','Become a tester','Download Lebo Dads']);
  const urls=['https://groups.google.com/g/lebo-dads-beta-testers','https://play.google.com/apps/testing/app.lebodads','https://play.google.com/store/apps/details?id=app.lebodads'];
  for(const [i,url] of urls.entries()){
    await expect(steps.nth(i)).toBeVisible();
    await expect(steps.nth(i)).toHaveAttribute('href',url);
    await expect(steps.nth(i)).toHaveAttribute('target','_blank');
  }
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await page.locator('#iphoneLink').click();
  await expect(page.locator('#apple')).toBeVisible();
  await expect(steps.first()).toBeHidden();
  await page.goto('/beta#install');
  await expect(page.locator('#install .action')).toBeInViewport();
  await page.goto('/beta#invite-step');
  await expect(page.locator('#invite-step h2')).toBeInViewport();
  await expect(page.locator('#invite-step #copy:visible,#invite-step #codeSource:visible')).toHaveCount(1);
});
