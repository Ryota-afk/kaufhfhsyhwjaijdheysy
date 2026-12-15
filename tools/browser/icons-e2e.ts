// アイコンの登録の画面の確かめ（Playwright、Chromium。docs/plan.md の EV-9）。先に npm run build が必要。
// 使い方：npx tsx tools/browser/icons-e2e.ts <ランクバトルの画面の画像> <x1,y1;x2,y2;…6つ（画素）> <名前1,…,名前6（日本語）>
//  1. 画像を選び、6匹の名前を入れ、6か所を押すと、切り抜きが6つ出る
//  2. 保存すると、偽の GitHub に data/env/icons/<id>.json が PUT され、押した場所（割合）・6匹・64×64 の PNG が入っている
//  3. 画面のエラーがない
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const [file, tapArg, nameArg] = process.argv.slice(2);
const taps = tapArg.split(';').map(p => p.split(',').map(Number));
const names = nameArg.split(',');
const server = spawn('npx', ['vite', 'preview', '--port', '4178', '--strictPort'], { stdio: 'ignore', detached: true });
const url = 'http://localhost:4178/kaufhfhsyhwjaijdheysy/icons.html';
for (let i = 0; i < 50; i++) { try { await fetch(url); break; } catch { await new Promise(r => setTimeout(r, 300)); } }
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
const errors: string[] = [];
page.on('pageerror', (e: any) => errors.push(String(e)));
const puts: any[] = [];
await page.route('https://api.github.com/**', async (route: any) => {
  const req = route.request();
  if (req.method() === 'GET') return route.fulfill({ status: 404, body: '{}' });
  puts.push({ url: req.url(), body: JSON.parse(req.postData()) });
  return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ commit: { sha: 'fake' } }) });
});
let ok = true;
const check = (cond: boolean, what: string) => { console.log(`${cond ? '合格' : '不合格'}：${what}`); if (!cond) ok = false; };

await page.goto(url);
await page.evaluate(() => localStorage.setItem('champions.githubToken', 'github_pat_test1234'));
await page.reload();
await page.waitForSelector('#file', { timeout: 60000 });
await page.setInputFiles('#file', file);
await page.waitForFunction(() => (document.getElementById('cv') as HTMLCanvasElement)?.width > 0);
for (let i = 0; i < 6; i++) await page.fill(`.f-name[data-i="${i}"]`, names[i]);
for (const [x, y] of taps) {
  const box = await page.$eval('#cv', (c: any) => { const r = c.getBoundingClientRect(); return { left: r.left, top: r.top, w: r.width, h: r.height, W: c.width, H: c.height }; });
  await page.mouse.click(box.left + x * box.w / box.W, box.top + y * box.h / box.H);
}
check(await page.$$eval('#crops img', (l: any[]) => l.length) === 6, '切り抜きが6つ出る');
await page.screenshot({ path: '.build/icons.png', fullPage: true });
await page.click('#save');
await page.waitForFunction(() => document.getElementById('msg')?.textContent?.includes('保存しました'), null, { timeout: 10000 });
const p = puts[0];
const doc = p && JSON.parse(Buffer.from(p.body.content, 'base64').toString('utf8'));
check(!!p && /\/contents\/data\/env\/icons\/i\d+\.json$/.test(p.url), `書き込み先（${p?.url ?? 'なし'}）`);
check(doc?.mons?.length === 6 && doc.taps.length === 6 && doc.side > 0, `6匹・押した場所・大きさがある（${JSON.stringify(doc?.mons?.map((m: any) => m.species))}、${JSON.stringify(doc?.taps)}、${doc?.side}）`);
const tapErr = doc ? Math.max(...doc.taps.map(([fx, fy]: number[], i: number) => Math.hypot(fx * doc.width - taps[i][0], fy * doc.height - taps[i][1]))) : 99;
check(tapErr < 2, `押した場所のずれ ${tapErr.toFixed(2)} 画素`);
check(!!doc && doc.mons.every((m: any) => Buffer.from(m.png, 'base64').subarray(1, 4).toString() === 'PNG'), '切り抜きが PNG');
check(errors.length === 0, `画面のエラーなし（${errors.join(' ／ ')}）`);
if (doc) { const { writeFileSync, mkdirSync } = await import('node:fs'); mkdirSync('.build', { recursive: true }); writeFileSync('.build/icons-sample.json', JSON.stringify(doc)); }
await browser.close();
try { process.kill(-server.pid!); } catch { /* 止まっている */ }
console.log(ok ? '全部合格' : '不合格あり');
process.exit(ok ? 0 : 1);
