import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkDirective from 'remark-directive';
const parser = unified().use(remarkParse).use(remarkDirective);
function findDirectives(nodes, name) {
  return nodes.flatMap((node) => [
    ...(node.type === 'containerDirective' && node.name === name ? [node] : []),
    ...(node.children ? findDirectives(node.children, name) : []),
  ]);
}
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

  const sidebarNav = page.locator('.sidebar-nav');
  await sidebarNav.evaluate((nav) => { nav.scrollTop = 120; });
  const sidebarScrollBefore = await sidebarNav.evaluate((nav) => nav.scrollTop);
  await page.locator('.lesson-nav-item').nth(1).click();
  await page.waitForURL('**/#/lesson/processes-threads-io');
  assert.ok(Math.abs(await sidebarNav.evaluate((nav) => nav.scrollTop) - sidebarScrollBefore) <= 1, 'Lesson navigation should retain curriculum scroll position');

  // 2. Client-side search check
  const search = page.getByRole('textbox', { name: 'Search the handbook' });
  await page.keyboard.press('Control+k');
  assert.equal(await search.evaluate((input) => document.activeElement === input), true, 'Ctrl+K should focus the header search');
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
  assert.ok(exCount >= 3, `Expected >= 3 exercises on what-is-backend, found ${exCount}`);

  // The first exercise is a technology-neutral design challenge; the second is a coding lab with copyable reference code.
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

  assert.match(await hintBtn1.innerText(), /Hide Hints|Next Hint/);

  // Verify progressive navigation on a lesson that contains multi-hint exercises.
  await page.goto(`${base}#/lesson/sessions-cookies-bearer-tokens`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.exercise-card');
  const multiHintCandidates = page.locator('.exercise-card');
  let multiHintCard = null;
  for (let index = 0; index < await multiHintCandidates.count(); index += 1) {
    const candidate = multiHintCandidates.nth(index);
    const hintButton = candidate.locator('.exercise-btn-hint');
    if (await hintButton.count()) {
      await hintButton.click();
      if (/Next Hint/.test(await hintButton.innerText())) {
        multiHintCard = candidate;
        break;
      }
    }
  }
  assert.ok(multiHintCard, 'Expected at least one exercise with progressive hints');
  const progressiveHintButton = multiHintCard.locator('.exercise-btn-hint');
  await progressiveHintButton.click();
  assert.equal(await multiHintCard.locator('.exercise-hint-item').count(), 2);

  await page.goto(`${base}#/lesson/what-is-backend`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.exercise-card');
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
  const solCopyBtn = ex2.locator('.exercise-solution-panel .code-copy-btn').first();
  {
    await ex2.locator('.exercise-btn-solution').click();
    await ex2.locator('.exercise-solution-panel').waitFor();
    await solCopyBtn.click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.match(copied, /function sendJson/);
    assert.equal(copied.trim(), (await ex2.locator('.exercise-solution-panel pre code').first().textContent()).trim());
    await ex2.locator('.exercise-solution-panel').getByText('Copied', { exact: true }).first().waitFor();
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

  // Deterministic technical trace: step state, scenario independence, reset, keyboard, and reduced motion.
  const trace = page.locator('[data-visualization-id="trace-backend-request-boundary"]');
  await trace.waitFor();
  const traceNext = trace.getByRole('button', { name: 'Next Step' });
  await traceNext.focus();
  await page.keyboard.press('Enter');
  await trace.getByText('Step 1 of 5').waitFor();
  assert.match(await trace.locator('.trace-data').innerText(), /itemId=book-101/);
  const nextTrace = page.locator('[data-visualization-id="trace-backend-request-response"]');
  assert.equal(await nextTrace.getByText('Ready', { exact: true }).count(), 1, 'Trace state must be independent');
  const traceScenario = trace.getByLabel('Visualization scenario');
  await traceScenario.selectOption('1');
  await traceNext.click();
  await traceNext.click();
  await traceNext.click();
  await trace.getByText('Step 3 of 4').waitFor();
  assert.match(await trace.locator('.trace-data').innerText(), /400 invalid quantity/i);
  await trace.getByRole('button', { name: 'Restart' }).click();
  await page.goto(`${base}#/lesson/networking-ip-sockets-dns`, { waitUntil: 'domcontentloaded' });
  const httpTrace = page.locator('[data-visualization-id="trace-network-dns-connection"]');
  await httpTrace.waitFor();
  await httpTrace.getByLabel(/Simulated one-way network latency/).fill('100');
  await httpTrace.getByText(/about 200 ms of network delay/).waitFor();
  await httpTrace.getByLabel('Visualization scenario').selectOption('1');
  await httpTrace.getByRole('button', { name: 'Next Step' }).click();
  await httpTrace.getByText('Step 1 of 6').waitFor();
  assert.match(await httpTrace.locator('.trace-explanation').innerText(), /no new DNS lookup, TCP handshake, or TLS handshake/i);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await httpTrace.getByRole('button', { name: 'Play trace' }).click();
  await httpTrace.getByRole('button', { name: 'Pause trace' }).waitFor();
  await httpTrace.getByRole('button', { name: 'Pause trace' }).click();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await httpTrace.getByRole('button', { name: 'Restart' }).click();

  await page.goto(`${base}#/lesson/nestjs-request-lifecycle`, { waitUntil: 'domcontentloaded' });
  const nestTrace = page.locator('[data-visualization-id="trace-nest-guards-pipes-errors"]');
  await nestTrace.waitFor();
  await nestTrace.getByLabel('Visualization scenario').selectOption('1');
  await nestTrace.getByRole('button', { name: 'Next Step' }).click();
  await nestTrace.getByRole('button', { name: 'Next Step' }).click();
  await nestTrace.getByRole('button', { name: 'Next Step' }).click();
  await nestTrace.getByRole('button', { name: 'Next Step' }).click();
  assert.match(await nestTrace.locator('.trace-data').innerText(), /401 Unauthorized/);

  await page.goto(`${base}#/lesson/rbac-multitenancy-isolation`, { waitUntil: 'domcontentloaded' });
  const tenantTrace = page.locator('[data-visualization-id="trace-auth-tenant-boundary"]');
  await tenantTrace.waitFor();
  await tenantTrace.getByLabel('Visualization scenario').selectOption('1');
  for (let i = 0; i < 3; i += 1) await tenantTrace.getByRole('button', { name: 'Next Step' }).click();
  assert.match(await tenantTrace.locator('.trace-explanation').innerText(), /denied/i);

  await page.goto(`${base}#/lesson/delivery-guarantees-retries-dlq`, { waitUntil: 'domcontentloaded' });
  const leaseTrace = page.locator('[data-visualization-id="trace-worker-lease-crash"]');
  await leaseTrace.waitFor();
  for (let i = 0; i < 4; i += 1) await leaseTrace.getByRole('button', { name: 'Next Step' }).click();
  assert.match(await leaseTrace.locator('.trace-explanation').innerText(), /lease stale/i);

  // Independent transaction controls expose A/B interleavings without forcing a fixed playback order.
  await page.goto(`${base}#/lesson/transactions-acid-mvcc`, { waitUntil: 'domcontentloaded' });
  const transactions = page.locator('[data-visualization-id="trace-database-row-locks"]');
  await transactions.waitFor();
  await transactions.getByRole('button', { name: 'Advance A (0)' }).click();
  await transactions.getByText('Step 1 of 6').waitFor();
  await transactions.getByRole('button', { name: 'Advance B (0)' }).click();
  await transactions.getByText('Step 2 of 6').waitFor();
  assert.match(await transactions.locator('.trace-data').innerText(), /balance = 100/);
  await transactions.getByRole('button', { name: 'Restart' }).click();
  await transactions.getByRole('button', { name: 'Advance B (0)' }).click();
  await transactions.getByText('Step 2 of 6').waitFor();
  await transactions.getByRole('button', { name: 'Advance A (0)' }).click();
  await transactions.getByText('Step 1 of 6').waitFor();
  await page.goto(`${base}#/lesson/what-is-backend`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.exercise-card');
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
      const count = findDirectives(tree.children, name).length;
      assert.equal(await page.locator(selector).count(), count, lesson.id + ' ' + name);
    }
    const visualizationCount = findDirectives(tree.children, 'visualization').length;
    const visualizationCards = page.locator('.trace-card');
    assert.equal(await visualizationCards.count(), visualizationCount, lesson.id + ' visualizations');
    for (let index = 0; index < visualizationCount; index += 1) {
      const card = visualizationCards.nth(index);
      assert.equal(await card.getByText('Ready', { exact: true }).count(), 1, `${lesson.id} trace ${index} should start idle`);
      await card.getByRole('button', { name: 'Next Step' }).click();
      assert.match(await card.locator('.trace-step-meta').innerText(), /Step 1 of/);
      await card.getByRole('button', { name: 'Restart' }).click();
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

  await page.getByRole('button', { name: 'Search the handbook (Control or Command K)' }).click();
  await page.waitForSelector('.sidebar-open');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Search lessons');

  const systemThemePage = await browser.newPage({ colorScheme: 'dark' });
  await systemThemePage.goto(base, { waitUntil: 'domcontentloaded' });
  await systemThemePage.waitForSelector('html.dark');
  assert.equal(await systemThemePage.evaluate(() => localStorage.getItem('flow-theme')), 'dark', 'First visit should respect the OS dark preference');
  await systemThemePage.locator('.theme-switch').click();
  await systemThemePage.waitForSelector('html.light');
  await systemThemePage.reload({ waitUntil: 'domcontentloaded' });
  await systemThemePage.waitForSelector('html.light', { state: 'attached' });
  await systemThemePage.close();

  assert.deepEqual(errors, [], `Browser errors: ${errors.join('; ')}`);
  console.log(
    `Smoke passed on ${base}: ${lessons.length} lessons, ${arcs.length} modules, interactive exercises/hints/solutions/disclosures, stateful visualization controls/scenarios/failures, keyboard nav, copy, theme, progress, all Mermaid SVGs, and mobile layout verified.`,
  );
} finally {
  await browser.close();
  await site?.close();
}
