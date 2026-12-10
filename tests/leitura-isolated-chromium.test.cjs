'use strict';

const assert = require('node:assert/strict');
const { before, after, test } = require('node:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require('playwright');

const html = readFileSync(join(__dirname, '..', 'index.html'), 'utf8');
const APP = 'https://leitura.asf.surf/';
const CSS = 'https://asf.surf/asf-standard.css?v=20261209';
const STANDARD = 'https://asf.surf/asf-standard.js?v=20261209';
const LEGACY = 'https://acarolmourad-commits.github.io/asf-app/asf-network.js';
const NETWORK = 'https://asf.surf/asf-network.js';
const MARINE = 'https://marine-api.open-meteo.com/v1/marine?latitude=-23.7854&longitude=-45.97716&hourly=wave_height,wave_period,wave_direction,swell_wave_height,swell_wave_period,swell_wave_direction&forecast_days=1&timezone=America%2FSao_Paulo&cell_selection=sea';
const media = new Map([[CSS,/^text\/css\b/i],[STANDARD,/(?:java|ecma)script\b/i],[LEGACY,/(?:java|ecma)script\b/i],[MARINE,/^application\/json\b/i]]);
let browser, assets, row, replayNow, expected;

async function capture(url) {
  assert.ok(media.has(url));
  const opts = { method:'GET', redirect:'manual', signal:AbortSignal.timeout(20000) };
  if (url === MARINE) opts.headers = { Origin: new URL(APP).origin };
  let res = await fetch(url, opts);
  if ([301,302,303,307,308].includes(res.status)) {
    const next = new URL(res.headers.get('location'),url).href;
    assert.ok(url === LEGACY && next === NETWORK, 'only the known first-party asset redirect is allowed');
    res = await fetch(next, opts);
  }
  assert.equal(res.status,200, new URL(url).hostname + new URL(url).pathname + ' returned ' + res.status);
  const type = res.headers.get('content-type') ?? '';
  assert.match(type,media.get(url));
  const body = await res.text();
  assert.ok(body.length > 100 && body.length < 300000,'expected asset or data body size');
  const cors = res.headers.get('access-control-allow-origin');
  console.log('Captured ' + new URL(url).hostname + new URL(url).pathname + ' as ' + type.split(';')[0]);
  return {body,type,cors};
}

before(async () => {
  for (const url of [CSS,STANDARD,LEGACY]) assert.ok(html.includes(url), 'exact draft links ' + url);
  const urls = [CSS,STANDARD,LEGACY,MARINE];
  const captured = await Promise.all(urls.map(capture));
  assets = new Map(urls.map((url,i)=>[url,captured[i]]));
  assert.match(assets.get(CSS).body,/\.asf-standard-bar/);
  assert.match(assets.get(STANDARD).body,/function prepareNavigation/);
  assert.match(assets.get(LEGACY).body,/asf-network-bar/);
  assert.ok(['*',new URL(APP).origin].includes(assets.get(MARINE).cors),'marine API permits the app origin');
  const j = JSON.parse(assets.get(MARINE).body);
  assert.equal(j.timezone,'America/Sao_Paulo');
  assert.ok(Number.isInteger(j.utc_offset_seconds));
  const columns = ['wave_height','wave_period','wave_direction','swell_wave_height','swell_wave_period','swell_wave_direction'];
  const times = j.hourly.time;
  for (const key of columns) assert.equal(j.hourly[key].length,times.length);
  const slots = times.map(t => Date.parse(t+'Z') - j.utc_offset_seconds*1000);
  assert.ok(slots.every(Number.isFinite));
  const captureNow = Date.now();
  let idx=slots.findIndex(ms=>ms<=captureNow && captureNow-ms<3600000);
  const hasValues=i=>i>=0 && columns.some(k=>Number.isFinite(j.hourly[k][i]));
  if (!hasValues(idx)) idx=slots.findIndex((_,i)=>hasValues(i));
  assert.ok(idx>=0, 'the recorded public response has at least one printable row');
  row=times[idx];
  replayNow=new Date(slots[idx]+300000);
  const [localDate, localHour] = row.split('T');
  expected=localDate.split('-').reverse().join('/')+' às '+localHour;
  console.log('Recorded one real marine response: ' + times.length + ' hours, ' + columns.length + ' fields, local offset ' + j.utc_offset_seconds + '; replay at a modeled hour, not a surf assessment');
  browser=await chromium.launch({headless:true});
});
after(async () => { if(browser) await browser.close(); });

for (const width of [320,390,1280]) {
  test(width + ' px: exact draft with real ASF shared assets and recorded marine data', async () => {
    const context=await browser.newContext({viewport:{width,height:width<400?760:900},locale:'pt-BR',timezoneId:'America/Sao_Paulo',serviceWorkers:'block'});
    const fulfilled = new Set();
    const blocked = new Set();
    // Replay only already verified first-party bodies and one ordinary public API response.
    // The browser itself makes no live requests; fonts, ads and other destinations are blocked.
    await context.addInitScript(()=>{if(location.origin==='https://leitura.asf.surf')localStorage.setItem('asf_leitura_spot','2');});
    await context.route('**/*',async route=>{
      const r=route.request(),url=r.url();
      if(r.method()==='GET' && url===APP && r.isNavigationRequest())
        return route.fulfill({status:200,contentType:'text/html; charset=utf-8',body:html});
      if(r.method()==='GET' && assets.has(url) && !r.isNavigationRequest()){
        const v=assets.get(url), headers={'content-type':v.type};
        if(v.cors)headers['access-control-allow-origin']=v.cors;
        fulfilled.add(url);
        return route.fulfill({status:200,headers,body:v.body});
      }
      blocked.add(new URL(url).hostname);
      return route.abort('blockedbyclient');
    });
    try {
      const page=await context.newPage();
      await page.clock.install({time:replayNow});
      await page.goto(APP,{waitUntil:'load'});
      assert.match(await page.title(),/ASF Leitura de Mar/);
      assert.ok(await page.getByRole('heading',{name:/Treinador de leitura de mar/}).isVisible());
      assert.ok(await page.getByRole('heading',{name:/Previsão regional de ondas/}).isVisible());
      const bar=page.getByRole('navigation',{name:'Navegação da rede ASF',exact:true});
      await bar.waitFor({state:'visible'});
      assert.equal(await bar.count(),1);
      assert.equal(await bar.evaluate(el=>getComputedStyle(el).display),'flex');
      assert.equal(await page.locator('body').evaluate(el=>getComputedStyle(el).getPropertyValue('--asf-primary').trim()),'#00788e');
      assert.equal(await bar.locator('a[data-asf-link="home"]').getAttribute('href'),'https://asf.surf/');
      assert.equal(await bar.locator('a[data-asf-link="guide"]').getAttribute('href'),'https://asf.surf/guia-apps.html');
      assert.equal(await bar.locator('a[data-asf-link="forecast"]').getAttribute('href'),'https://previsao.asf.surf/');
      assert.equal(await page.locator('#asf-network-bar').count(),1);
      assert.match(await page.locator('#spot option:checked').textContent(),/Itaguaré/);
      const view=page.locator('#live');
      await view.locator('.stats').waitFor({state:'visible'});
      assert.ok((await view.innerText()).includes(expected+' (hora local)'));
      assert.equal(await view.locator('.stat').count(),6);
      assert.doesNotMatch(await view.innerText(),/bom p\/ iniciantes|entrada segura|condições ideais/i);
      assert.match(await view.innerText(),/não mede risco no mar/);
      assert.ok(await page.getByText(/Um intervalo de calmaria não confirma que é seguro entrar/).isVisible());
      assert.doesNotMatch(await page.locator('main').innerText(),/entra na janela calma/);
      assert.deepEqual([...fulfilled].sort(),[CSS,STANDARD,LEGACY,MARINE].sort());
      assert.ok(blocked.has('pagead2.googlesyndication.com'),'the exact draft attempted advertising, which was blocked');
      const size=await page.evaluate(()=>({w:innerWidth,root:document.documentElement.scrollWidth,body:document.body.scrollWidth}));
      assert.equal(size.w,width);
      assert.ok(Math.max(size.root,size.body)<=width,'no horizontal overflow: '+JSON.stringify(size));
      const skip=page.getByRole('link',{name:'Pular para o conteúdo',exact:true});
      assert.equal(await skip.count(),1);
      await page.keyboard.press('Tab');
      assert.ok(await skip.evaluate(el=>el===document.activeElement),'skip is first keyboard stop');
      const target=await skip.getAttribute('href');
      assert.match(target,/^#asf-main/);
      await page.keyboard.press('Enter');
      await page.waitForURL(APP+target);
      assert.ok(await page.locator('main').evaluate(el=>el===document.activeElement),'skip reaches actual main content');
      const answer=page.locator('#ops').getByRole('button').first();
      await answer.focus();
      for(let i=0;i<3;i++)await page.keyboard.press('Enter');
      await page.clock.runFor(1500);
      const title=page.locator('#q');
      assert.match(await title.innerText(),/^2\/10/);
      assert.ok(await title.evaluate(el=>el===document.activeElement));
      await page.keyboard.press('Tab');
      assert.ok(await answer.evaluate(el=>el===document.activeElement));
    } finally {
      await context.close();
    }
  });
}
