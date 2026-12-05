import assert from 'node:assert/strict';

const { chromium, webkit } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const engine = process.env.PLAYWRIGHT_BROWSER || 'chromium';
const browser = engine === 'webkit'
  ? await webkit.launch()
  : await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome' });

try {
  const page = await browser.newPage({ isMobile: true, viewport: { width: 390, height: 844 } });
  const end = Date.parse('2027-06-01T00:00:00Z');
  const start = end - 100 * 86400000;
  await page.clock.install({ time: start - 1000 });
  await page.clock.pauseAt(start);
  await page.route('https://**/*', route => {
    const data = route.request().url().includes('/site_promotions?') ? [{
      active: true, banner_enabled: true, banner_pages: ['cars-2.html'],
      coupon_code: 'SAVE10', ends_at: new Date(end).toISOString()
    }] : [];
    return route.fulfill({ json: data });
  });
  await page.goto(new URL('../cars-2.html', import.meta.url).href);
  const digits = page.locator('.promo-banner .promo-time-unit strong');
  await digits.first().waitFor();
  for (const values of [['100', '00', '00', '00'], ['99', '23', '59', '59']]) {
    assert.deepEqual(await digits.allTextContents(), values);
    for (const width of [320, 390, 520, 521, 760]) {
      await page.setViewportSize({ width, height: 844 });
      const measurements = await digits.evaluateAll(nodes => nodes.map(node => {
        const box = node.parentElement.getBoundingClientRect();
        const number = node.getBoundingClientRect();
        const label = node.nextElementSibling.getBoundingClientRect();
        return [getComputedStyle(node).fontSize, box.width, box.height, number.top, number.height, label.top];
      }));
      for (const [font, ...geometry] of measurements) {
        assert.equal(font, measurements[0][0], 'Unequal digit sizes at width ' + width);
        geometry.forEach((value, i) => assert.ok(Math.abs(value - measurements[0][i + 1]) < 1,
          'Unequal countdown dimensions or alignment at width ' + width));
      }
    }
    await page.clock.runFor(1000);
  }
  console.log('Mobile countdown alignment passed in ' + engine);
} finally {
  await browser.close();
}
