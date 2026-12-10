'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { after, before, test } = require('node:test');
const { chromium } = require('playwright');

const html = readFileSync(join(__dirname, '..', 'index.html'), 'utf8');
const app = 'https://asf-leitura.test/';
const api = 'https://marine-api.open-meteo.com/v1/marine';
const t0 = new Date('2026-12-10T15:31:00Z');
const paused = new Date('2026-12-10T15:32:00Z');
const widths = [320, 390, 1280];
const fullyMissing = {
  utc_offset_seconds: -10800,
  hourly: {
    time: ['2026-12-10T12:00'],
    wave_height: [null],
    wave_period: [null],
    wave_direction: [null],
    swell_wave_height: [null],
    swell_wave_period: [null],
    swell_wave_direction: [null]
  }
};

let browser;
before(async () => {
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  if (browser) await browser.close();
});

async function openApp(width, run) {
  const context = await browser.newContext({
    viewport: { width, height: width < 400 ? 760 : 900 },
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
    serviceWorkers: 'block'
  });
  const requests = [];
  let stubCount = 0;
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.href === app && request.isNavigationRequest()) {
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    }
    if (url.origin + url.pathname === api && request.method() === 'GET') {
      requests.push(url.href);
      stubCount++;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify(fullyMissing)
      });
    }
    return route.abort();
  });
  try {
    const page = await context.newPage();
    await page.clock.install({ time: t0 });
    await page.goto(app);
    assert.match(await page.title(), /ASF Leitura de Mar/);
    assert.ok(await page.getByRole('heading', { name: /Treinador de leitura de mar/ }).isVisible());
    assert.ok(await page.getByRole('heading', { name: /Previsão regional de ondas/ }).isVisible());
    await page.locator('#live .stats').waitFor({ state: 'visible' });
    await page.clock.pauseAt(paused);
    assert.equal(stubCount, 1, 'one synthetic forecast request');
    assert.equal(new URL(requests[0]).searchParams.get('timezone'), 'America/Sao_Paulo');
    await run(page);
  } finally {
    await context.close();
  }
}

async function noOverflow(page, width) {
  const sizes = await page.evaluate(() => ({
    viewport: innerWidth,
    html: document.documentElement.scrollWidth,
    body: document.body.scrollWidth
  }));
  assert.equal(sizes.viewport, width);
  assert.ok(Math.max(sizes.html, sizes.body) <= width,
    'horizontal overflow at ' + width + ' px: ' + JSON.stringify(sizes));
}

for (const width of widths) {
  test(width + ' px: missing data stays visible without safety classification', async () => {
    await openApp(width, async page => {
      const view = page.locator('#live');
      const cells = view.getByText('Dado indisponível', { exact: true });
      assert.equal(await cells.count(), 6);
      for (const cell of await cells.all()) assert.ok(await cell.isVisible());
      assert.doesNotMatch(await view.innerText(), /(?:bom p\/ iniciantes|bom para iniciantes|adequado para iniciantes|entrada segura|alinhado|desalinhado|\(0°\))/i);
      assert.match(await view.innerText(), /não mede risco no mar/);
      assert.match(await page.locator('#modelo-nota').innerText(), /não indicam se é seguro entrar/);
      await noOverflow(page, width);
    });
  });

  for (const key of ['Enter', 'Space']) {
    test(width + ' px: repeated native ' + key + ' advances only one question and keeps focus', async () => {
      await openApp(width, async page => {
        const question = page.locator('#q');
        const answer = page.locator('#ops').getByRole('button').first();
        assert.match(await question.innerText(), /^1\/10/);
        await answer.focus();
        assert.equal(await answer.evaluate(el => el === document.activeElement), true);
        for (let press = 0; press < 3; press++) await page.keyboard.press(key);
        assert.match(await question.innerText(), /^1\/10/, 'feedback stays on question 1 during the timer');
        assert.equal(await page.locator('#ops .certa').count(), 1, 'only one answer is marked');
        await page.clock.runFor(1500);
        assert.match(await question.innerText(), /^2\/10/, 'duplicate presses must not skip question 2');
        await page.clock.runFor(1500);
        assert.match(await question.innerText(), /^2\/10/, 'no duplicate timer may trigger a later skip');
        await noOverflow(page, width);
        const focus = await page.evaluate(() => {
          const el = document.activeElement;
          return {
            correct: !!el?.matches('#q, #ops button'),
            tag: el?.tagName,
            id: el?.id
          };
        });
        assert.equal(focus.correct, true,
          'focus after auto-advance must move to the new heading or answer; got ' + JSON.stringify(focus));
        assert.equal(focus.id, 'q', 'the new question heading receives focus');
        await page.keyboard.press('Tab');
        assert.ok(await page.locator('#ops button').first().evaluate(el => el === document.activeElement),
          'one Tab from the question heading reaches the first new answer');
      });
    });
  }
}

for (const width of widths) {
  test(width + ' px: initial focus untouched, no theft after leaving answers, final heading focused', async () => {
    await openApp(width, async page => {
      const heading = page.locator('#q');
      const outside = page.locator('#spot');
      const answer = page.locator('#ops button').first();
      assert.equal(await page.evaluate(() => document.activeElement.tagName), 'BODY',
        'initial rendering must not take focus');
      await answer.focus();
      await page.keyboard.press('Enter');
      await outside.focus();
      await page.clock.runFor(1500);
      assert.match(await heading.innerText(), /^2\/10/);
      assert.ok(await outside.evaluate(el => el === document.activeElement),
        'focus stays outside the quiz when the reader moved away');
      await answer.focus();
      for (let number = 2; number <= 10; number++) {
        assert.match(await heading.innerText(), new RegExp('^' + number + '/10'));
        await page.keyboard.press('Space');
        await page.clock.runFor(1500);
        assert.ok(await heading.evaluate(el => el === document.activeElement),
          'focus belongs to the heading after answering question ' + number);
        if (number < 10) {
          await page.keyboard.press('Tab');
          assert.ok(await answer.evaluate(el => el === document.activeElement));
        }
      }
      assert.match(await heading.innerText(), /Fim! Você acertou \d+ de 10/);
      assert.equal(await page.locator('#ops button').count(), 0);
      assert.ok(await heading.isVisible());
      await noOverflow(page, width);
    });
  });
}
