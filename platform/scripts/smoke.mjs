import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkDirective from 'remark-directive';
const parser = unified().use(remarkParse).use(remarkDirective);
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
  await search.fill('A larger value can leave a client waiting');
  assert.equal(await page.locator('.lesson-nav-item').count(), 0);
  await search.fill('SKIP LOCKED');
  await page.locator('.lesson-nav-item').first().click();
  await page.waitForURL('**/#/lesson/**');
  await search.fill('');

  // 3. Interactive Exercise, Progressive Hints, Hidden Solutions, Copy, Keyboard, & Complete Implementation checks
  await page.goto(`${base}#/lesson/what-is-backend`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('.exercise-card');
  const exercises = page.locator('.exercise-card');
  const exCount = await exercises.count();
  assert.ok(exCount >= 2, `Expected >= 2 exercises on what-is-backend, found ${exCount}`);

  const ex1 = exercises.nth(0);
  const ex2 = exercises.nth(1);

  // Solutions & hints must be collapsed on initial load
  assert.equal(await ex1.locator('.exercise-hints-list').count(), 0);
  assert.equal(await ex1.locator('.exercise-solution-panel').count(), 0);
  assert.equal(await ex2.locator('.exercise-solution-panel').count(), 0);

  // Progressive hint reveal via keyboard (focus + Enter)
  const hintBtn1 = ex1.locator('.exercise-btn-hint');
  await hintBtn1.focus();
  await page.keyboard.press('Enter');
  await ex1.locator('.exercise-hint-item').first().waitFor();
  assert.equal(await ex1.locator('.exercise-hint-item').count(), 1);

  {
    await ex1.locator('.exercise-btn-hint').click();
    assert.equal(await ex1.locator('.exercise-hint-item').count(), 2);
  }

  // Reveal Solution on Exercise 1 -> Exercise 2 MUST stay collapsed (independent state)
  const solBtn1 = ex1.locator('.exercise-btn-solution');
  assert.equal(await solBtn1.getAttribute('aria-expanded'), 'false');
  await solBtn1.click();
  await ex1.locator('.exercise-solution-panel').waitFor();
  assert.equal(await solBtn1.getAttribute('aria-expanded'), 'true');
  assert.equal(
    await ex2.locator('.exercise-solution-panel').count(),
    0,
    'Revealing Exercise 1 solution must not reveal Exercise 2 solution',
  );

  // Read the clipboard to catch lost syntax-highlighted tokens.
  const solCopyBtn = ex1.locator('.exercise-solution-panel .code-copy-btn').first();
  {
    await solCopyBtn.click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.match(copied, /function sendJson/);
    assert.equal(copied.trim(), (await ex1.locator('.exercise-solution-panel pre code').first().textContent()).trim());
    await ex1.locator('.exercise-solution-panel').getByText('Copied', { exact: true }).first().waitFor();
  }

  // Hide Solution toggle works
  await solBtn1.click();
  assert.equal(await ex1.locator('.exercise-solution-panel').count(), 0);
  assert.equal(await solBtn1.getAttribute('aria-expanded'), 'false');

  // Complete Implementation disclosure: collapsed on load, expands via keyboard Space/click, shows copyable code, collapses
  const implCard = page.locator('.complete-impl-card').first();
  await implCard.waitFor();
  assert.equal(await implCard.locator('.complete-impl-body').count(), 0);
  const implToggle = implCard.locator('.complete-impl-toggle');
  assert.equal(await implToggle.getAttribute('aria-expanded'), 'false');
  await implToggle.focus();
  await page.keyboard.press('Space');
  await implCard.locator('.complete-impl-body').waitFor();
  assert.equal(await implToggle.getAttribute('aria-expanded'), 'true');
  await implCard.locator('.complete-impl-body .code-copy-btn').first().click();
  await implCard.locator('.complete-impl-body').getByText('Copied', { exact: true }).first().waitFor();
  await implToggle.click();
  assert.equal(await implCard.locator('.complete-impl-body').count(), 0);

  // 4. Progress & Light/Dark theme persistence + Diagram re-render check
  await page.locator('.complete-btn').click();
  await page.waitForSelector('.complete-btn.completed');
  await page.locator('.theme-switch').click();
  await page.waitForSelector('html.dark');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('html.dark .complete-btn.completed');
  await ex2.locator('.exercise-btn-solution').click();
  await ex2.locator('.exercise-solution-panel .hljs-keyword').first().waitFor();
  await ex2.locator('.exercise-btn-solution').click();
  await page.waitForSelector('.diagram-svg svg');
  assert.equal(await page.locator('.diagram-error').count(), 0);

  // Switch back to light mode
  await page.locator('.theme-switch').click();
  await page.waitForSelector('html.light');
  await page.waitForSelector('.diagram-svg svg');
  assert.equal(await page.locator('.diagram-error').count(), 0);

  // 5. Visit every single lesson route, verify heading, prose, collapsed exercises, and all Mermaid SVGs
  for (const lesson of lessons) {
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(`${base}#/lesson/${lesson.id}`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { level: 1, name: lesson.title, exact: true }).waitFor();
    assert.ok((await page.locator('.prose-content').count()) === 1, `Missing prose on ${lesson.id}`);
    const md = readFileSync(`../course/curriculum/${lesson.contentFile}`, 'utf8');
    const tree = parser.parse(md);
    for (const [name, selector] of [['exercise', '.exercise-card'], ['complete-implementation', '.complete-impl-card']]) {
      const count = tree.children.filter(c => c.type === 'containerDirective' && c.name === name).length;
      assert.equal(await page.locator(selector).count(), count, lesson.id + ' ' + name);
    }
    assert.equal(await page.locator('.exercise-hints-list, .complete-impl-body').count(), 0);
    assert.equal(
      await page.locator('.exercise-solution-panel').count(),
      0,
      `Solutions leaked open on initial load of ${lesson.id}`,
    );

    const expectedDiagrams = tree.children.filter(c => c.type === 'code' && c.lang === 'mermaid').length;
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

  // 6. Mobile responsive layout check across overview, concepts, and interactive exercises
  await page.setViewportSize({ width: 375, height: 812 });
  for (const path of ['', '#/lesson/minimal-http-server', '#/lesson/what-is-backend']) {
    await page.goto(`${base}${path}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('main');
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(width <= 375, `Mobile overflow (${width}px) on ${path || 'overview'}`);
  }
  // Open an exercise solution on mobile and confirm zero horizontal overflow
  await page.locator('.exercise-btn-solution').first().click();
  await page.locator('.exercise-solution-panel').first().waitFor();
  const mobileExpandedWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(
    mobileExpandedWidth <= 375,
    `Mobile overflow (${mobileExpandedWidth}px) when solution expanded`,
  );

  await page.getByLabel('Open course navigation').click();
  await page.waitForSelector('.sidebar-open');

  assert.deepEqual(errors, [], `Browser errors: ${errors.join('; ')}`);
  console.log(
    `Smoke passed on ${base}: ${lessons.length} lessons, ${arcs.length} modules, interactive exercises/hints/solutions/disclosures, keyboard nav, copy, theme, progress, all Mermaid SVGs, and mobile layout verified.`,
  );
} finally {
  await browser.close();
  await site?.close();
}
