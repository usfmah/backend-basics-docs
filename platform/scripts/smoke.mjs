import { chromium } from 'playwright';
import { preview } from 'vite';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const { arcs, lessons } = JSON.parse(
  readFileSync('../course/curriculum/course-index.json', 'utf8'),
);
const site = process.argv[2]
  ? null
  : await preview({ preview: { host: '127.0.0.1', port: 4188, strictPort: true } });
const base = process.argv[2] ?? 'http://127.0.0.1:4188/backend-basics-docs/';

const browser = await chromium.launch({
  executablePath: process.env.CHROME || undefined,
});

try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 960 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('response', (r) => {
    if (r.url().startsWith(base) && r.status() >= 400) {
      errors.push(`HTTP ${r.status()} ${r.url()}`);
    }
  });
  await page.route('https://fonts.**', (r) => r.abort());
  page.setDefaultTimeout(15000);

  // 1. Overview page check
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.unit-row');
  assert.equal(await page.locator('.unit-row').count(), lessons.length);
  assert.equal(await page.locator('.unit').count(), arcs.length);
  const overviewText = await page.locator('main').innerText();
  assert.ok(!/V1 ARCHIVE|CURRICULUM V2|Original 62 lessons/i.test(overviewText));

  // 2. Client-side search check
  const search = page.getByLabel('Search lessons');
  await search.fill('SKIP LOCKED');
  await page.locator('.lesson-nav-item').first().click();
  await page.waitForURL('**/#/lesson/**');
  await search.fill('');

  // 3. Navigate directly to a known lesson, test diagrams, copy, progress & theme persistence
  await page.goto(`${base}#/lesson/docuflow-s3-presigned-uploads`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('.diagram-svg svg');
  assert.equal(await page.locator('.diagram-error').count(), 0);

  await page.locator('.code-copy-btn').first().click();
  await page.getByText('Copied', { exact: true }).first().waitFor();

  await page.locator('.complete-btn').click();
  await page.waitForSelector('.complete-btn.completed');

  // Toggle theme (default is light -> switch to dark)
  await page.locator('.theme-switch').click();
  await page.waitForSelector('html.dark');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('html.dark .complete-btn.completed');

  // Switch back to light and verify Mermaid renders cleanly in light mode too
  await page.locator('.theme-switch').click();
  await page.waitForSelector('html.light');
  await page.waitForSelector('.diagram-svg svg');
  assert.equal(await page.locator('.diagram-error').count(), 0);

  // 4. Visit every single lesson route, verify heading, prose, and all Mermaid SVGs
  for (const lesson of lessons) {
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(`${base}#/lesson/${lesson.id}`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { level: 1, name: lesson.title, exact: true }).waitFor();
    assert.ok((await page.locator('.prose-content').count()) === 1, `Missing prose on ${lesson.id}`);

    const md = readFileSync(`../course/curriculum/${lesson.contentFile}`, 'utf8');
    const expectedDiagrams = (md.match(/^```mermaid$/gm) || []).length;
    if (expectedDiagrams > 0) {
      await page.waitForFunction(
        (n) => document.querySelectorAll('.diagram-svg svg').length >= n,
        expectedDiagrams,
      );
    }
    assert.equal(
      await page.locator('.diagram-error').count(),
      0,
      `Mermaid render error on ${lesson.id}`,
    );
  }

  // 5. Mobile responsive layout check on overview + sample concept + sample practical lessons
  await page.setViewportSize({ width: 375, height: 812 });
  for (const path of ['', '#/lesson/what-is-backend', '#/lesson/docuflow-production-deployment']) {
    await page.goto(`${base}${path}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('main');
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(width <= 375, `Mobile overflow (${width}px) on ${path || 'overview'}`);
  }
  await page.getByLabel('Open course navigation').click();
  await page.waitForSelector('.sidebar-open');

  assert.deepEqual(errors, [], `Browser errors: ${errors.join('; ')}`);
  console.log(
    `Smoke passed on ${base}: ${lessons.length} lessons, ${arcs.length} modules, all Mermaid SVGs, search, copy, theme, progress, and mobile layout verified.`,
  );
} finally {
  await browser.close();
  await site?.close();
}
