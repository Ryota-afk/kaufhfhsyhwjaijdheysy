// M-D への対応の確かめ（Playwright、Chromium）。先に npm run build が必要。2026-12-02
// パーティの入力画面に、M-D で増えたポケモン（ヒードラン等）と M-C で禁止だった持ち物（こだわりハチマキ等）のチーム
// （test/fixtures/md-team.json）を日本語で入力し、次を確かめる：
//  1. ポケモン・持ち物の候補に出る
//  2. 入力の確認に問題が出ない
//  3. 実数値が Showdown（チャンピオンズの計算）の数と一致する
//  4. 保存して再読み込みすると入力が戻る
// 使い方：npx tsx tools/browser/md-e2e.ts
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { loadShowdown, FORMAT } from '../showdown/load.ts';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const fixture = JSON.parse(readFileSync('test/fixtures/md-team.json', 'utf8'));
const ja = JSON.parse(readFileSync('data/names/ja.json', 'utf8'));
const toID = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const STATS = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'];
const PS = loadShowdown();
const dex = PS.Dex.forFormat(FORMAT);
// 期待する実数値：Showdown で対戦を作り、メガシンカ前の実数値を読む
const want: Record<string, number>[] = (() => {
  const b = new PS.Battle({ formatid: FORMAT, seed: '1,2,3,4' });
  const team = fixture.mons.map((m: any) => ({ name: '', level: 50, ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 }, ...m }));
  b.setPlayer('p1', { team }); b.setPlayer('p2', { team });
  return b.sides[0].pokemon.map((p: any) => ({ hp: p.maxhp, ...p.storedStats }));
})();

const server = spawn('npx', ['vite', 'preview', '--port', '4177', '--strictPort'], { stdio: 'ignore', detached: true });
const url = 'http://localhost:4177/kaufhfhsyhwjaijdheysy/party.html';
for (let i = 0; i < 50; i++) { try { await fetch(url); break; } catch { await new Promise(r => setTimeout(r, 300)); } }
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
const errors: string[] = [];
page.on('pageerror', (e: any) => errors.push(String(e)));
await page.route('https://api.github.com/**', (route: any) => route.fulfill({ status: 404, body: '{}' }));
let ok = true;
const check = (cond: boolean, what: string) => { console.log(`${cond ? '合格' : '不合格'}：${what}`); if (!cond) ok = false; };

await page.goto(url);
await page.waitForSelector('.mon', { timeout: 60000 });
const options = async (id: string) => page.$$eval(`#${id} option`, (os: any[]) => os.map(o => o.value));
const spOpts = await options('dl-species'), itOpts = await options('dl-items');
for (const id of ['heatran', 'latias', 'latios', 'dondozo', 'tatsugiri', 'regieleki', 'regidrago', 'flamigo'])
  check(spOpts.includes(ja.species[id]), `ポケモンの候補に「${ja.species[id]}」がある`);
for (const id of ['heatranite', 'latiosite', 'tatsugirinite', 'choiceband', 'choicespecs', 'assaultvest', 'weaknesspolicy'])
  check(itOpts.includes(ja.items[id]), `持ち物の候補に「${ja.items[id]}」がある`);

await page.fill('#party-name', 'M-Dの確かめ');
for (const [i, m] of fixture.mons.entries()) {
  const card = () => page.locator(`.mon[data-slot="${i}"]`);
  await card().locator('.f-species').fill(ja.species[toID(m.species)]);
  await card().locator('.f-species').dispatchEvent('change');
  await card().locator('.f-item').fill(ja.items[toID(m.item)]);
  await card().locator('.f-item').dispatchEvent('change');
  await card().locator('.f-ability').selectOption(dex.abilities.get(m.ability).name);
  await card().locator('.f-nature').selectOption(m.nature);
  for (const s of STATS) await card().locator(`.f-sp[data-stat="${s}"]`).fill(String(m.evs[s]));
  for (const [k, mv] of m.moves.entries()) {
    await card().locator(`.f-move[data-k="${k}"]`).fill(ja.moves[toID(mv)]);
    await card().locator(`.f-move[data-k="${k}"]`).dispatchEvent('change');
  }
}
// 保存（合い鍵なし：このブラウザだけ）。Showdown の検査は保存のときに行われる
await page.click('#save');
await page.waitForFunction(() => /このブラウザに保存しました/.test(document.getElementById('msg')?.textContent ?? ''), null, { timeout: 60000 });
const problems = (await page.locator('#problems').textContent())!;
check(problems.includes('問題はありません'), `入力の確認に問題が出ない（${problems.trim().slice(0, 120)}）`);
const readStats = async () => {
  const out: Record<string, number>[] = [];
  for (let i = 0; i < 6; i++) { const r: Record<string, number> = {}; for (const s of STATS) r[s] = Number(await page.locator(`.mon[data-slot="${i}"] .stat[data-stat="${s}"]`).textContent()); out.push(r); }
  return out;
};
const stats = await readStats();
check(want.every((w, i) => STATS.every(s => stats[i][s] === w[s])), '実数値が Showdown の数と6匹×6項目すべて一致する');
await page.screenshot({ path: '.build/md-party.png', fullPage: true });
// 再読み込み（このブラウザへの保存から戻る）
await page.reload();
await page.waitForSelector('.mon', { timeout: 60000 });
const back: string[] = [];
for (let i = 0; i < 6; i++) { const c = page.locator(`.mon[data-slot="${i}"]`); back.push(`${await c.locator('.f-species').inputValue()}@${await c.locator('.f-item').inputValue()}`); }
check(JSON.stringify(back) === JSON.stringify(fixture.mons.map((m: any) => `${ja.species[toID(m.species)]}@${ja.items[toID(m.item)]}`)), `再読み込み後、6匹と持ち物が戻る（${back.join('、')}）`);
check(JSON.stringify(await readStats()) === JSON.stringify(stats), '再読み込み後も実数値が同じ');
if (errors.length) console.log('ページのエラー：', errors);
check(!errors.length, 'ページのエラーがない');
await browser.close();
process.kill(-server.pid!);
console.log(ok ? 'すべて合格' : '不合格あり');
process.exitCode = ok ? 0 : 1;
