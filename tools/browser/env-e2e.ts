// 環境の入力の画面の確かめ（Playwright、Chromium。docs/plan.md の EV-10）。先に npm run build が必要。
//  1. 流行りのポケモン1匹（持ち物・技つき）を日本語で入れて保存すると、偽の GitHub に data/env/sightings/<id>.json が正しい中身で PUT される
//  2. 構築（6匹）を入れて保存すると、同じく PUT され、6匹がそろっている
//  3. 分からない名前を入れると、保存せずに理由を出す
//  4. 入れたものが一覧に出る。画面のエラーがない
// スクリーンショットを .build/env.png に保存する。
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const server = spawn('npx', ['vite', 'preview', '--port', '4177', '--strictPort'], { stdio: 'ignore', detached: true });
const url = 'http://localhost:4177/kaufhfhsyhwjaijdheysy/env.html';
for (let i = 0; i < 50; i++) { try { await fetch(url); break; } catch { await new Promise(r => setTimeout(r, 300)); } }
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
const errors: string[] = [];
page.on('pageerror', (e: any) => errors.push(String(e)));
const puts: any[] = [];
await page.route('https://api.github.com/**', async (route: any) => {
  const req = route.request();
  if (req.method() === 'GET') return route.fulfill({ status: 404, body: '{}' });
  puts.push({ url: req.url(), auth: req.headers()['authorization'], body: JSON.parse(req.postData()) });
  return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ commit: { sha: 'fake' } }) });
});
let ok = true;
const check = (cond: boolean, what: string) => { console.log(`${cond ? '合格' : '不合格'}：${what}`); if (!cond) ok = false; };
const decode = (b64: string) => JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));

await page.goto(url);
await page.evaluate(() => localStorage.setItem('champions.githubToken', 'github_pat_test1234'));
await page.reload();
await page.waitForSelector('.mon', { timeout: 60000 });

// 1. 1匹
await page.fill('.mon .f-species', 'アローラキュウコン');
await page.fill('.mon .f-item', 'ひかりのねんど');
await page.fill('.mon .f-move[data-k="0"]', 'オーロラベール');
await page.fill('.mon .f-move[data-k="1"]', 'ムーンフォース');
await page.click('#save');
await page.waitForFunction(() => document.getElementById('msg')?.textContent?.includes('リポジトリに保存しました'), null, { timeout: 10000 });
const p1 = puts[0];
const s1 = p1 && decode(p1.body.content);
check(!!p1 && /\/contents\/data\/env\/sightings\/s\d+\.json$/.test(p1.url), `1匹：書き込み先が data/env/sightings/<id>.json（${p1?.url ?? 'なし'}）`);
check(p1?.auth === 'Bearer github_pat_test1234', '1匹：合い鍵つきで書き込む');
check(s1?.kind === 'mon' && s1.mons.length === 1 && s1.mons[0].species === 'Ninetales-Alola' && s1.mons[0].item === 'lightclay'
  && JSON.stringify(s1.mons[0].moves) === JSON.stringify(['auroraveil', 'moonblast']), `1匹：中身 ${JSON.stringify(s1)}`);

// 3. 分からない名前
await page.click('input[name=kind][value=team]');
await page.waitForSelector('.mon[data-i="5"]');
const six = ['ガブリアス', 'アシレーヌ', 'ヒードラン', 'ボーマンダ', 'ゴリランダー', 'ラティオス'];
for (let i = 0; i < 6; i++) await page.fill(`.mon[data-i="${i}"] .f-species`, i === 5 ? 'ラティオスX' : six[i]);
await page.click('#save');
await page.waitForTimeout(300);
const msg3 = await page.textContent('#msg');
check(puts.length === 1 && !!msg3?.includes('ラティオスX'), `分からない名前：保存せず理由を出す（${msg3}）`);

// 2. 構築
await page.fill('.mon[data-i="5"] .f-species', six[5]);
await page.click('#save');
await page.waitForFunction(() => document.getElementById('msg')?.textContent?.includes('リポジトリに保存しました'), null, { timeout: 10000 });
const s2 = puts[1] && decode(puts[1].body.content);
check(s2?.kind === 'team' && s2.mons.map((m: any) => m.species).join(',') === 'Garchomp,Primarina,Heatran,Salamence,Rillaboom,Latios', `構築：中身 ${JSON.stringify(s2?.mons?.map((m: any) => m.species))}`);

// 4. 一覧とエラー
const rows = await page.$$eval('section.box table tbody tr', (trs: any[]) => trs.map((t: any) => t.textContent ?? ''));
check(rows.length === 2 && rows.some((r: string) => r.includes('アローラキュウコン') || r.includes('キュウコン')) && rows.every((r: string) => r.includes('リポジトリ')), `一覧に2件（${rows.join(' ／ ')}）`);
check(errors.length === 0, `画面のエラーなし（${errors.join(' ／ ')}）`);
await page.screenshot({ path: '.build/env.png', fullPage: true });
await browser.close();
try { process.kill(-server.pid!); } catch { /* 止まっている */ }
console.log(ok ? '全部合格' : '不合格あり');
process.exit(ok ? 0 : 1);
