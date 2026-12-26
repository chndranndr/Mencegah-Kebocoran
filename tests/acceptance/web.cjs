const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { chromium } = require('playwright-core');

async function check() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage({ baseURL: process.env.WEB_BASE_URL || 'http://localhost:3000' });
    const failures = [];
    page.on('pageerror', error => failures.push(error.name));
    page.on('console', message => {
      if (message.type() === 'error') failures.push('console error at ' + message.location().url.split('?')[0]);
    });
    page.on('response', response => {
      const path = new URL(response.url()).pathname;
      if (path.startsWith('/api/') && response.status() >= 400) failures.push(path + ' ' + response.status());
    });
    await page.goto('/register');
    await page.locator('input[type=email]').fill(randomUUID() + '@example.test');
    await page.locator('input[type=password]').fill(randomUUID());
    await page.locator('button[type=submit]').click();
    await page.getByText('Kekayaan Bersih', { exact: true }).first().waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await page.getByText('Kekayaan Bersih', { exact: true }).first().waitFor();
    assert.deepEqual(failures, []);
    console.log('Browser registration, dashboard and mobile reload passed');
  } finally {
    await browser.close();
  }
}
check().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
