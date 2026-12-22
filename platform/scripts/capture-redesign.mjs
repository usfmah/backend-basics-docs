import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { preview } from 'vite';

const output = resolve(process.argv[2] ?? '/tmp/backend-docs-redesign');
mkdirSync(output, { recursive: true });
const site = await preview({ preview: { host: '127.0.0.1', port: 4191, strictPort: true } });
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });

try {
  const captures = [
    { file: 'handbook-light-desktop.png', lesson: 'what-is-backend', width: 1440, height: 1024, theme: 'light' },
    { file: 'handbook-dark-desktop.png', lesson: 'transactions-acid-mvcc', width: 1440, height: 1024, theme: 'dark' },
    { file: 'handbook-light-mobile.png', lesson: 'what-is-backend', width: 390, height: 844, theme: 'light' },
    { file: 'handbook-dark-tablet.png', lesson: 'query-execution-explain-plans', width: 1024, height: 900, theme: 'dark' },
    { file: 'handbook-light-trace.png', lesson: 'what-is-backend', trace: 'trace-backend-request-boundary', width: 1440, height: 900, theme: 'light' },
    { file: 'handbook-dark-trace.png', lesson: 'transactions-acid-mvcc', trace: 'trace-database-row-locks', width: 1440, height: 900, theme: 'dark' },
  ];

  for (const capture of captures) {
    const page = await browser.newPage({ viewport: { width: capture.width, height: capture.height }, colorScheme: capture.theme });
    await page.addInitScript((theme) => localStorage.setItem('flow-theme', theme), capture.theme);
    await page.goto(`http://127.0.0.1:4191/backend-basics-docs/#/lesson/${capture.lesson}`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { level: 1 }).waitFor();
    if (capture.trace) {
      const trace = page.locator(`[data-visualization-id="${capture.trace}"]`);
      await trace.scrollIntoViewIfNeeded();
      if (capture.lesson === 'transactions-acid-mvcc') {
        await trace.getByRole('button', { name: 'Advance A (0)' }).click();
        await trace.getByRole('button', { name: 'Advance B (0)' }).click();
      } else {
        await trace.getByRole('button', { name: 'Next Step' }).click();
      }
    }
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);
    await page.screenshot({ path: resolve(output, capture.file), fullPage: false });
    await page.close();
  }
  process.stdout.write(`Captured ${captures.length} handbook screenshots in ${output}\n`);
} finally {
  await browser.close();
  await site.close();
}
