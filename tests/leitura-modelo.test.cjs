'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const html = process.env.ASF_LEITURA_TEST_HTML || readFileSync(path.join(__dirname, '../index.html'), 'utf8');
const script = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]).find(s => s.includes('const SPOTS='));
assert.ok(script, 'inline app script exists');
const clock = Date.parse('2026-12-10T15:31:00Z');
const fields = ['wave_height','wave_period','wave_direction','swell_wave_height','swell_wave_period','swell_wave_direction'];
const missing = 'Dado indisponível';

function data({ times = ['2026-12-10T00:00','2026-12-10T12:00','2026-12-10T13:00'], offset = -10800 } = {}) {
  const hourly = { time: times };
  const values = [[90,0,91],[30,8,31],[190,0,191],[80,0.4,81],[40,10,41],[290,0,291]];
  for (let i = 0; i < fields.length; i++) hourly[fields[i]] = values[i];
  return { utc_offset_seconds: offset, hourly };
}

function element(tag = 'div') {
  let markup = '';
  const classes = new Set();
  return {
    tag, children: [], textContent: '', value: '',
    get innerHTML() { return markup; },
    set innerHTML(content) { markup = content; this.children = []; },
    classList: { add: (...args) => args.forEach(token => classes.add(token)), contains: token => classes.has(token) },
    appendChild(node) { this.children.push(node); },
  };
}

function fixture(fetchOutput, now = clock) {
  const nodes = new Map();
  const cache = new Map();
  const requests = [];
  const scheduled = [];
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, element(id === 'spot' ? 'select' : 'div'));
    return nodes.get(id);
  };
  const context = {
    Date: class extends Date { static now() { return now; } },
    document: { getElementById: get, createElement: element },
    localStorage: { getItem: x => cache.get(x), setItem: (x, y) => cache.set(x, y) },
    fetch: (url) => {
      requests.push(url);
      // Responses are synthetic. No network, storage service, or actual beach calls.
      return typeof fetchOutput === 'function' ? fetchOutput(url) : Promise.resolve({ok:true, json:async()=>fetchOutput});
    },
    setTimeout: fn => scheduled.push(fn),
  };
  runInNewContext(script, context, {filename:'index.html:app'});
  return { get, requests, pending: () => scheduled.length, advance: () => scheduled.shift()() };
}

const tick = async () => { await new Promise(r => setImmediate(r)); };
const result = app => app.get('live').innerHTML;
const missingFields = markup => (markup.match(/Dado indisponível/g) || []).length;

test('a entrada do app usa a linha vigente no fuso do modelo e não a primeira ou a futura', async () => {
  const app = fixture(data());
  await tick();
  const markup = result(app);
  assert.match(markup, /Horário da previsão: 10\/12\/2026 às 12:00 \(hora local\)/);
  assert.match(markup, /<b>0\.0 m<\/b><span>Altura total das ondas<\/span>/);
  assert.match(markup, /<b>N \(0°\)<\/b><span>Direção das ondas<\/span>/);
  assert.match(markup, /<b>160°<\/b><span>Diferença entre swell e orientação da praia<\/span>/);
  assert.match(markup, /não mede risco no mar/);
  assert.doesNotMatch(markup, /90\.0 m|91\.0 m|Alinhado|iniciantes/);
  assert.deepEqual(app.get('spot').children.map(x => x.textContent), ['Maresias','Juquehy','Itaguaré (Bertioga)','Riviera de São Lourenço','Barra do Una']);
  assert.equal(app.requests.length, 1);
  const uri = new URL(app.requests[0]);
  assert.equal(uri.origin + uri.pathname, 'https://marine-api.open-meteo.com/v1/marine');
  assert.deepEqual([...uri.searchParams.keys()], ['latitude','longitude','hourly','forecast_days','timezone','cell_selection']);
  assert.equal(uri.searchParams.get('timezone'), 'America/Sao_Paulo');
  assert.equal(uri.searchParams.get('forecast_days'), '1');
  assert.equal(uri.searchParams.get('cell_selection'), 'sea');
  assert.equal(uri.searchParams.get('hourly'), fields.join(','));
});

test('aceita a própria hora e offset zero; não aceita o limite de 60 minutos', async () => {
  const response = data({times:['2026-12-10T15:00'],offset:0});
  const atStart = fixture(response, Date.parse('2026-12-10T15:00:00Z'));
  const atEnd = fixture(response, Date.parse('2026-12-10T16:00:00Z'));
  await tick();
  assert.match(result(atStart), /às 15:00/);
  assert.match(result(atEnd), /Dado indisponível: previsão sem linha válida/);
  assert.doesNotMatch(result(atEnd), /class="stats"/);
});

test('não renderiza hora futura, datas inválidas ou data sem offset verificado', async () => {
  const badDate = data({times:['2026-02-30T15:00'],offset:0});
  const missingOffset = data();
  delete missingOffset.utc_offset_seconds;
  for (const response of [data({times:['2026-12-10T13:00']}),badDate,missingOffset,data({offset:'-10800'}),{}]) {
    const app = fixture(response);
    await tick();
    assert.match(result(app), /Dado indisponível: previsão sem linha válida/);
    assert.doesNotMatch(result(app), /class="stats"|Horário da previsão:/);
  }
});

test('nulos e listas ausentes ficam indisponíveis sem direção 0° ou parecer de adequação', async () => {
  const response = data();
  for (const f of fields) response.hourly[f] = [null,null,null];
  delete response.hourly.swell_wave_height;
  const app = fixture(response);
  await tick();
  assert.equal(missingFields(result(app)), 6);
  assert.doesNotMatch(result(app), /N \(0°\)|Alinhado|Desalinhado|iniciantes/);
});

test('dados parciais e inválidos afetam apenas o campo correspondente', async () => {
  const response = data();
  response.hourly.wave_height[1] = '0.5';
  response.hourly.wave_period[1] = 0;
  response.hourly.wave_direction[1] = 361;
  response.hourly.swell_wave_height[1] = 0;
  response.hourly.swell_wave_period[1] = -5;
  response.hourly.swell_wave_direction[1] = null;
  const app = fixture(response);
  await tick();
  assert.equal(missingFields(result(app)), 5);
  assert.match(result(app), /<b>0\.0 m<\/b><span>Altura do swell principal<\/span>/);
  assert.doesNotMatch(result(app), /361°|<b>0 s|<b>-5 s|N \(0°\)|Alinhado/);
});

test('falha de rede mostra indisponibilidade, sem renderizar uma leitura', async () => {
  for (const mock of [async()=>({ok:false}),async()=>{throw new Error('offline');}]) {
    const app = fixture(mock);
    await tick();
    assert.match(result(app), /Dado indisponível: não foi possível consultar a previsão/);
    assert.doesNotMatch(result(app), /class="stats"/);
  }
});

test('uma resposta antiga não sobrescreve a seleção de referência mais recente', async () => {
  const pending = [];
  const app = fixture(() => new Promise(resolve => pending.push(resolve)));
  assert.equal(pending.length,1);
  app.get('spot').value = '1';
  app.get('spot').onchange();
  assert.equal(pending.length,2);
  const later = data();
  later.hourly.wave_height[1]=1.2;
  pending[1]({ok:true,json:async()=>later});
  await tick();
  assert.match(result(app), /<b>1\.2 m<\/b>/);
  pending[0]({ok:true,json:async()=>data()});
  await tick();
  assert.match(result(app), /<b>1\.2 m<\/b>/);
  assert.doesNotMatch(result(app), /<b>0\.0 m<\/b>/);
});

test('o HTML mantém controles nativos e o quiz aborda corrente/canal nos controles reais do app', async () => {
  assert.match(html, /<label for="spot">Ponto de referência<\/label>\s*<select id="spot" aria-describedby="modelo-nota"><\/select>/);
  assert.match(html, /<div id="live" aria-live="polite">/);
  assert.doesNotMatch(html, /leitura ao vivo|em tempo real|a cada 6h|bom p\/ iniciantes|use para sair/);
  assert.match(html, /agenciasp\.sp\.gov\.br\/seguranca-publica\/9-em-cada-10-mortes/);
  assert.match(html, /https:\/\/seguranca\.asf\.surf\//);
  const app = fixture(data());
  await tick();
  for (const q of [1,2,3,4]) {
    assert.match(app.get('q').textContent, new RegExp('^'+q+'/10'));
    const buttons = app.get('ops').children;
    assert.equal(buttons.length,3);
    assert.ok(buttons.every(x => x.tag === 'button'));
    if(q===2)assert.match(buttons[0].textContent,/não confirma segurança/);
    if(q===4)assert.match(buttons[1].textContent,/nadar contra a corrente/);
    buttons[q>=3?1:0].onclick();
    assert.ok(buttons[q>=3?1:0].classList.contains('certa'));
    if(q===4)assert.match(app.get('fb').textContent,/sinalize para pedir ajuda/);
    app.advance();
  }
});
test('sondagem: duas ativações antes da transição não deveriam pular uma pergunta', () => {
  const app = fixture(data());
  const button = app.get('ops').children[0];
  button.onclick();
  button.onclick();
  assert.equal(app.pending(),1);
  app.advance();
  assert.match(app.get('q').textContent, /^2\/10/);
});

test('cada referência costeira usa as coordenadas documentadas e pede célula marítima', async () => {
  const app = fixture(data());
  const spot = app.get('spot');
  const expected = [["Maresias","-23.7916","-45.57391"],["Juquehy","-23.76888","-45.72843"],["Itaguaré (Bertioga)","-23.7854","-45.97716"],["Riviera de São Lourenço","-23.79834","-46.00314"],["Barra do Una","-23.76227","-45.76468"]];
  for (let i = 1; i < expected.length; i++) {
    spot.value=String(i);
    spot.onchange();
  }
  await tick();
  assert.equal(app.requests.length, expected.length);
  assert.deepEqual(spot.children.map(x => x.textContent), expected.map(x => x[0]));
  for (const [i, entry] of expected.entries()) {
    const uri = new URL(app.requests[i]);
    assert.deepEqual([uri.searchParams.get('latitude'),uri.searchParams.get('longitude')],entry.slice(1));
    assert.equal(uri.searchParams.get('cell_selection'),'sea');
  }
  assert.match(html, /referência costeira\. O modelo seleciona uma célula de previsão que pode ficar afastada/);
});

test('a pausa entre séries não é tratada pelo quiz como autorização para entrar', () => {
  const app = fixture(data());
  for (let i = 0; i < 6; i++) {
    app.get('ops').children[0].onclick();
    app.advance();
  }
  assert.match(app.get('q').textContent, /^7\/10.*O que essa pausa permite concluir/);
  const options = app.get('ops').children;
  assert.match(options[1].textContent, /sem confirmar segurança para entrar/);
  options[1].onclick();
  assert.ok(options[1].classList.contains('certa'));
  assert.match(app.get('fb').textContent, /não confirma que é seguro entrar.*sinalização.*guarda-vidas/);
  assert.doesNotMatch(app.get('fb').textContent, /boa hora para remar|janela de entrada/);
  app.advance();
  assert.match(app.get('q').textContent, /^8\/10/);
  const guide = html.match(/<h3>3\. Séries \(sets\)<\/h3>\s*<p>([^]*?)<\/p>/)?.[1];
  assert.match(guide, /Um intervalo de calmaria não confirma que é seguro entrar\. Respeite a sinalização e a orientação dos guarda-vidas\./);
  assert.doesNotMatch(guide, /entra na janela calma|janela de entrada/);
});
