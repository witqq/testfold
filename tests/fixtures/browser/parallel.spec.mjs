import { test as base, expect } from '@playwright/test';
import { coverageFixture, coverageTest } from 'testfold/playwright';
const options = {
  trustedOrigins: [process.env.APP_ORIGIN],
  maps: { '/a.js': process.env.MAPS + '/a.js.map', '/b.js': process.env.MAPS + '/b.js.map' },
};
const existing = base.extend({ key: 'b' });
const second = existing.extend(coverageFixture(options));
const first = coverageTest(options);
first('alpha', async ({ page }, info) => {
  await page.goto(process.env.APP_ORIGIN + '/a');
  await expect(page.locator('body')).toHaveText('a');
  if (process.env.RETRY && !process.env.TESTFOLD_ARTIFACTS_DIR.includes('attempt-'))
    throw Error('transient');
  if (process.env.FLAKE && !info.retry) throw Error('transient');
  if (process.env.REDIRECT) {
    await page.goto(process.env.FOREIGN_URL);
    await expect(page.locator('body')).toHaveText('safe');
    await page.goto(process.env.APP_ORIGIN + '/redirect');
    await expect(page.locator('body')).toHaveText('safe');
  }
});
second('beta', async ({ page, key }) => {
  await page.goto(process.env.APP_ORIGIN + '/' + key);
  await expect(page.locator('body')).toHaveText(key);
});
