'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const { chromium } = require('playwright-core');
const { engineeringReview } = require('../services/intakeReviewDocument');
const { parsed, inbox, machines, samplePaper } = require('./fixtures/intake-review/document');
const { exportMachineBatch } = require('../modules/steel-rebar/bvbs');

const publicDir = path.join(__dirname, '..', 'public');
// Include common abbreviations and their lookalikes, then detect a Hebrew
// abbreviation after a number as well. The central dictionary is excluded.
const unitLiteral = /(?:(?<![א-ת])[א-ת]{1,3}["״”׳'][א-ת]{1,3}(?![א-ת])|מילימטר(?:ים)?|סנטימטר(?:ים)?|קילוגרמ(?:ים?|ות))/u;
function checkUnitSource(source) {
  const decoded = source.replace(/\\u05f4|&#(?:1524|x5f4);/gi, '\u05f4');
  assert.doesNotMatch(decoded, unitLiteral, 'Hebrew unit literals must reside in the display dictionary');
}

async function readLayout(page) {
  return page.evaluate(() => {
    const panelTop = selector => document.querySelector(selector).getBoundingClientRect().top + window.scrollY;
    const frame = document.querySelector('#line-scroll-frame');
    const scroller = frame.querySelector('.line-scroll');
    const hint = getComputedStyle(frame.querySelector('.scroll-hint'));
    const root = document.querySelector('main');
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const unisolated = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (/[\p{Script=Latin}\p{Decimal_Number}]/u.test(node.textContent)
          && parent.getClientRects().length && !parent.closest('bdi[dir=ltr]')) {
        unisolated.push(node.textContent.trim());
      }
    }
    return {
      pageWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
      tableOverflow: scroller.scrollWidth > scroller.clientWidth,
      hint: hint.display !== 'none' && hint.backgroundImage.includes('gradient'),
      source: panelTop('.review-source'), lines: panelTop('.review-lines'), inbox: panelTop('.review-inbox'),
      unisolated,
      problemLabels: [...root.querySelectorAll('tr[data-problem]')].every(row => row.querySelector('.row-problems li')?.textContent.trim()
        && row.querySelector('.row-alert')?.textContent.includes('בעיה')),
    };
  });
}

function checkLayout(layout, width) {
  assert.deepEqual(layout.unisolated, [], 'Latin text and numbers require directional isolation');
  assert.ok(layout.pageWidth <= layout.viewportWidth, 'the page overflows horizontally');
  if (layout.tableOverflow) assert.ok(layout.hint, 'the overflowing table has no visible CSS scroll hint');
  assert.equal(layout.problemLabels, true, 'a problem row needs a textual reason');
  if (width === 390) {
    assert.ok(layout.source < layout.lines && layout.lines < layout.inbox, 'source and extracted lines must precede the inbox');
    assert.ok(layout.lines < 560, 'mobile extracted lines begin too far down');
  }
}

test('unit guard rejects sample defects before linting the new screen', () => {
  for (const example of ['span.textContent = "12 מ״מ"', 'span.textContent = "מ״ת"', 'span.textContent = "ק\"ג"', '<span>7 ד״מ</span>']) {
    assert.throws(() => checkUnitSource(example), /unit literals/);
  }
  for (const file of ['intake-review.html', 'intake-review.js', 'intake-review.css']) {
    checkUnitSource(fs.readFileSync(path.join(publicDir, file), 'utf8'));
  }
});

test('the intake screen passes browser layout and evidence guards at 390 and 1280', { timeout: 60000 }, async t => {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH
    || (fs.existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  const browser = await chromium.launch({ executablePath, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const paper = await browser.newPage();
  await paper.setContent(samplePaper);
  const pdf = await paper.pdf({ preferCSSPageSize: true, printBackground: true });
  const dataUrl = 'data:application/pdf;base64,' + pdf.toString('base64');
  await paper.close();

  const app = express();
  app.get('/api/intake/review-documents', (_req, res) => res.json(inbox));
  app.get('/api/intake/configuration', (_req, res) => res.json({ machines, channels: [
    { id: 1, type: 'imap', name: 'תיבת הזמנות לדוגמה', host: 'mail.example.invalid', user: 'example@example.invalid', port: 993, folder: 'EXAMPLE', enabled: true },
    { id: 2, type: 'whatsapp', name: 'וואטסאפ לדוגמה', phoneId: '10001', number: '+12025550101', enabled: false },
  ] }));
  app.get('/api/intake/1/review-document', (_req, res) => res.json({
    id: 1, version: 1, locked: false, token: 'example-only', status: 'pending_review', canSendToProduction: true,
    customerName: parsed.customer_name, sender: parsed.from, journal: [],
    source: { filename: inbox[0].original_filename, mime: 'application/pdf', dataUrl, createdAt: inbox[0].created_at },
    ...engineeringReview(parsed, { machines }),
  }));
  app.get('/api/bvbs/intake/1/machines/1', (_req, res) => res.type('application/octet-stream')
    .send(exportMachineBatch(engineeringReview(parsed).rows.slice(0, 1), 'bvbs-2.0').content));
  for (const asset of ['pdf.mjs', 'pdf.worker.mjs']) {
    app.get('/intake-pdf/' + asset, (_req, res) => res.type('application/javascript').sendFile(require.resolve('pdfjs-dist/build/' + asset)));
  }
  app.use(express.static(publicDir));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/intake-review.html`;

  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 900 } });
    try {
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(url);
      await page.locator('#line-items tr').first().waitFor();
      await page.locator('#source-body canvas').waitFor();
      await page.evaluate(() => document.fonts.ready);
      if (width === 390) {
        await page.evaluate(() => {
          const frame = document.querySelector('#line-scroll-frame');
          const injected = document.createElement('style');
          injected.id = 'defective-example';
          injected.textContent = '.scroll-hint { display:none !important }';
          document.head.append(injected);
          const unisolated = document.createElement('span');
          unisolated.id = 'defective-direction-example';
          unisolated.textContent = 'EXAMPLE 13';
          frame.before(unisolated);
        });
        const broken = await readLayout(page);
        assert.throws(() => checkLayout(broken, width), /directional isolation/);
        assert.throws(() => checkLayout({ ...broken, unisolated: [] }, width), /no visible CSS scroll hint/);
        await page.evaluate(() => {
          document.querySelector('#defective-example').remove();
          document.querySelector('#defective-direction-example').remove();
        });
      }
      checkLayout(await readLayout(page), width);
      assert.equal(await page.getByRole('button', { name: 'שלח לייצור' }).isDisabled(), true);
      assert.equal(await page.getByRole('button', { name: 'הדפס תגיות' }).isDisabled(), true);
      assert.equal(await page.locator('tr[data-problem]').count(), 3);
      await page.getByRole('button', { name: 'EX-01' }).click();
      await page.locator('.source-mark').waitFor();
      assert.equal(await page.locator('#source-evidence').textContent(), 'האזור שסומן במסמך · EX-01 12 100 2400 20');
      await page.evaluate(() => window.scrollTo(0, 0));
      if (process.env.INTAKE_REVIEW_SCREENSHOTS_DIR) {
        const dir = process.env.INTAKE_REVIEW_SCREENSHOTS_DIR;
        fs.mkdirSync(dir, { recursive: true });
        await page.screenshot({ path: path.join(dir, `intake-review-${width}.png`) });
        await page.screenshot({ path: path.join(dir, `intake-review-${width}-full.png`), fullPage: true });
      }
      await page.getByRole('button', { name: 'EX-02' }).click();
      assert.equal(await page.locator('.source-mark').count(), 0);
      assert.match(await page.locator('#source-evidence').textContent(), /ראיה טקסטואלית בלבד/);
      await page.getByRole('button', { name: 'EX-04' }).click();
      await page.waitForFunction(() => document.querySelector('.source-sheet')?.dataset.page === '2');
      await page.locator('.source-mark').waitFor();
      await page.getByLabel('רק שורות בעייתיות').check();
      assert.equal(await page.locator('#line-items tr').count(), 3);
      await page.getByRole('button', { name: /ייצוא/ }).click();
      await page.getByRole('dialog', { name: 'ייצוא למכונה' }).waitFor();
      const downloading = page.waitForEvent('download');
      await page.getByRole('button', { name: 'הורד קובץ' }).click();
      assert.equal((await downloading).suggestedFilename(), 'intake-1-machine-1.abs');
      await page.goto(url.replace('intake-review.html', 'intake-settings.html'));
      await page.locator('#settings-content').waitFor();
      assert.equal(await page.locator('#machine-list .settings-entry').count(), 3);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (process.env.INTAKE_REVIEW_SCREENSHOTS_DIR) {
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: path.join(process.env.INTAKE_REVIEW_SCREENSHOTS_DIR, `intake-settings-${width}.png`), fullPage: true });
      }
      await page.getByRole('button', { name: 'הוסף ערוץ' }).click();
      await page.getByLabel('סוג ערוץ').selectOption('whatsapp');
      assert.equal(await page.getByLabel('משתנה סוד האפליקציה').inputValue(), '');
      await page.getByRole('button', { name: 'ביטול' }).click();
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  }
});
