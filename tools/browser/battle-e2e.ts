// 対戦の画面の通しの確かめ（Playwright、Chromium）。先に npm run build が必要。
// Node で Showdown の対戦（こちら：利用者のチーム2から3匹、相手：上位構築から3匹）を本当に打ち、毎ターン、
// 画面に見えることだけを利用者と同じ操作で入れる。次を確かめる：
//  1. 毎ターン、上位3手が出る。「記録して計算」から表示までの時間
//  2. 1ターンの入力の操作の回数
//  3. 途中でページを読み込み直しても、記録から同じ盤面に戻る
//  4. ページのエラーがない
// 使い方：npx tsx tools/browser/battle-e2e.ts [ターン数=8] [計算の秒数=25] [種=1]
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { loadShowdown, FORMAT } from '../showdown/load.ts';
import { makeRunner } from '../../src/engine/runner.ts';
import { shownPercent } from '../../src/infer/calc.ts';
import type { Action, Position, StatusID } from '../../src/engine/position.ts';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const [TURNS, SECS, SEED] = [8, 25, 1].map((d, i) => Number(process.argv[2 + i] ?? d));
const PS = loadShowdown();
const dex = PS.Dex.forFormat(FORMAT);
const Runner = makeRunner(PS, FORMAT);
const ja = JSON.parse(readFileSync('data/names/ja.json', 'utf8'));
const party = JSON.parse(readFileSync('test/fixtures/party-team2-screen.json', 'utf8'));
const teams = JSON.parse(readFileSync('data/seed/teams_m7.json', 'utf8'));
const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const J = (kind: string, n: string) => ja[kind][toID(n)] ?? n;
let st = SEED * 101 + 3; const rand = () => { st = (st * 16807) % 2147483647; return st / 2147483647; };

// 本当の対戦
// 相手：4位の構築。OPP_TEAM にファイルを渡すとその構築（M-D の確かめは test/fixtures/md-team.json）
const team = process.env.OPP_TEAM ? JSON.parse(readFileSync(process.env.OPP_TEAM, 'utf8')) : teams.find((t: any) => t.rank === 4);
const ourIdx = [0, 1, 2], oppIdx = [0, 1, 2];
const setOf = (m: any) => ({ species: m.species, item: toID(m.item), ability: toID(m.ability), nature: m.nature, evs: m.evs, moves: m.moves.map(toID) });
const truthPos: Position = { sides: [
  { mons: ourIdx.map(i => ({ set: setOf(party[i]), hp: 999, status: '' as StatusID })), active: 0 },
  { mons: oppIdx.map(i => ({ set: setOf(team.mons[i]), hp: 999, status: '' as StatusID })), active: 0 },
] };
const truth = new Runner(truthPos, SEED, true);
const b = truth.battle;

const server = spawn('npx', ['vite', 'preview', '--port', '4177', '--strictPort'], { stdio: 'ignore', detached: true });
const url = 'http://localhost:4177/kaufhfhsyhwjaijdheysy/battle.html';
for (let i = 0; i < 50; i++) { try { await fetch(url); break; } catch { await new Promise(r => setTimeout(r, 300)); } }
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 1 });
const errors: string[] = [];
page.on('pageerror', (e: any) => errors.push(String(e)));
page.on('console', (m: any) => { if (m.type() === 'error' || m.type() === 'warning') errors.push('console: ' + m.text()); });
page.on('worker', (w: any) => w.on('console', (m: any) => errors.push('worker: ' + m.text())));
// 保存済みのパーティ（チーム2）と計算時間をブラウザに入れておく
const partyDoc = { id: 'p-test', name: 'チーム2', updatedAt: '', mons: party.map((m: any) => ({ species: m.species, item: m.item, ability: m.ability, nature: m.nature, evs: m.evs, moves: m.moves, gender: m.gender })) };
await page.addInitScript(([p, ms]: any) => { if (!localStorage.getItem('champions.parties')) localStorage.setItem('champions.parties', JSON.stringify([p])); localStorage.setItem('champions.searchMs', String(ms)); }, [partyDoc, SECS * 1000]);
await page.goto(url);
await page.waitForSelector('#s-start', { timeout: 60000 });

let ops = 0, hpMismatch = 0, recMissing = 0, recBad = 0; let seenCheck = '';
const click = async (sel: string) => { await page.click(sel); ops++; };
const fill = async (sel: string, v: string) => { await page.fill(sel, v); await page.dispatchEvent(sel, 'change'); ops++; };
const select = async (sel: string, v: string) => { await page.selectOption(sel, v); ops++; };

// 準備
// 相手の6匹を入れると、選出のおすすめのくじが準備欄に入る。その後で、本当の対戦の3匹と先発に選び直す
for (let i = 0; i < 6; i++) await fill(`.s-opp[data-i="${i}"]`, J('species', team.mons[i].species));
await page.waitForFunction(() => /くじの結果|計算できません/.test(document.getElementById('s-select')?.innerText ?? ''), null, { timeout: 60000 });
for (let i = 0; i < 6; i++) { const want = ourIdx.includes(i), cur = await page.isChecked(`.s-pick[data-i="${i}"]`); if (want !== cur) await click(`.s-pick[data-i="${i}"]`); }
if (!(await page.isChecked(`input[name="s-lead"][value="${ourIdx[0]}"]`))) await click(`input[name="s-lead"][value="${ourIdx[0]}"]`);
await click(`input[name="s-opplead"][value="${oppIdx[0]}"]`);
// 先発の特性・持ち物の発動
const startLines: string[] = b.log;
const leadAb = startLines.map(l => /^\|-ability\|p2a: [^|]*\|([^|]*)/.exec(l)?.[1]).find(Boolean);
if (leadAb) await select('#s-oppab', toID(leadAb));
const setupOps = ops; ops = 0;
await click('#s-start');
const results: { turn: number; ms: number; ops: number; top: string[]; time?: string; fixes?: number; predMs?: number }[] = [];
const waitResult = async () => {
  const t0 = Date.now();
  try {
    await page.waitForFunction(() => { const w = (window as any).__battle; return w && !w.searching && w.result; }, null, { timeout: (SECS + 60) * 1000 });
  } catch (e) {
    console.log('画面：', (await page.evaluate(() => document.body.innerHTML.length)), (await page.textContent('body'))?.slice(0, 400));
    console.log('エラー：', errors); await page.screenshot({ path: '.build/battle-timeout.png', fullPage: true }); console.log('状態', await page.evaluate(() => { const w = (window as any).__battle; return JSON.stringify({ searching: w?.searching, hasView: !!w?.view, hasResult: !!w?.result, turns: w?.doc?.turns?.length }); }));
    throw e;
  }
  return Date.now() - t0;
};
let ms = await waitResult();
results.push({ turn: 0, ms, ops: 0, top: await page.$$eval('#result tr td strong', (xs: any[]) => xs.map(x => x.textContent)) });

for (let t = 0; t < TURNS && !b.ended; t++) {
  // 本当の対戦を1ターン進める（両者ランダム）
  const l0 = truth.legalActions(0), l1 = truth.legalActions(1);
  const before = b.turn; const logFrom = b.log.length;
  const oppActiveBefore = b.sides[1].active[0];
  let a0: Action | null = null, a1: Action | null = null;
  for (let k = 0; k < 8 && b.turn === before && !b.ended; k++) {
    a0 = l0[Math.floor(rand() * l0.length)] ?? null; a1 = l1[Math.floor(rand() * l1.length)] ?? null;
    // メガシンカは入力欄を試すため、選べるなら選ぶ
    truth.play(a0, a1);
  }
  if (b.ended || b.turn === before) break;
  const lines: string[] = b.log.slice(logFrom);
  const own = (l: string) => !l.includes('[from]') || l.includes('[from] lockedmove');
  const moveLines = lines.filter(l => /^\|move\|p[12]a:/.test(l) && own(l));
  const oppMoveLine = lines.find(l => l.startsWith(`|move|p2a: ${oppActiveBefore.name}|`) && own(l));
  ops = 0;
  // ① 相手の行動（ボタンは label を押す）
  const clickRadio = async (name: string, value: string) => { await page.click(`label:has(> input[name="${name}"][value="${value}"])`); ops++; };
  if (a1?.kind === 'switch') await clickRadio('t-opp', `switch ${oppIdx[a1.to]}`);
  else if (oppMoveLine) {
    const mv = oppMoveLine.split('|')[3];
    if (await page.$(`input[name="t-opp"][value="move ${toID(mv)}"]`)) await clickRadio('t-opp', `move ${toID(mv)}`);
    else { await clickRadio('t-opp', 'other'); await fill('#t-oppmove', J('moves', mv)); }
  } else await clickRadio('t-opp', 'none');
  if (lines.some(l => l.startsWith('|-mega|p2a'))) await click('#t-oppmega');
  // ② こちらの行動
  const ourMoved = lines.some(l => l.startsWith('|move|p1a') && own(l));
  if (a0?.kind === 'switch') await clickRadio('t-our', `switch ${a0.to}`);
  else if (a0?.kind === 'move' && ourMoved) await clickRadio('t-our', `move ${a0.slot}`);
  else await clickRadio('t-our', 'none');
  if (lines.some(l => l.startsWith('|-mega|p1a'))) await click('#t-ourmega');
  // ③ 予想が入るのを待ってから、本当の結果と違う欄だけ直す
  const tPred = Date.now();
  await page.waitForFunction(() => /予想を入れました|予想できません/.test(document.getElementById('t-predmsg')?.textContent ?? ''), null, { timeout: 30000 });
  const predMs = Date.now() - tPred;
  const opsBeforeFix = ops;
  const ourMovedMove = a0?.kind === 'move' && ourMoved, oppMoved = a1?.kind !== 'switch' && !!oppMoveLine;
  if (ourMovedMove && oppMoved && moveLines.length >= 2) {
    const want = moveLines[0].startsWith('|move|p2a') ? 'them' : 'us';
    const cur = await page.$eval('input[name="t-first"]:checked', (x: any) => x.value).catch(() => '');
    if (cur !== want) await clickRadio('t-first', want);
  }
  // 「ほかに起きたこと」は、要るときだけ開く（開くのも1回の操作）
  let detailsOpen = false;
  const openDetails = async () => { if (!detailsOpen) { await click('details > summary'); detailsOpen = true; } };
  if (lines.some(l => l.startsWith('|-crit|p2a'))) { await openDetails(); await click('#t-critopp'); }
  if (lines.some(l => l.startsWith('|-crit|p1a'))) { await openDetails(); await click('#t-critus'); }
  // ターンの後
  const s0 = b.sides[0].active[0], s1 = b.sides[1].active[0];
  const ourActive = ourIdx.findIndex(i => dex.species.get(party[i].species).baseSpecies === s0.baseSpecies.baseSpecies);
  const oppActive6 = team.mons.findIndex((m: any) => dex.species.get(m.species).baseSpecies === s1.baseSpecies.baseSpecies);
  for (const [k, i] of ourIdx.entries()) {
    const hp = b.sides[0].pokemon.find((p: any) => p.baseSpecies.baseSpecies === dex.species.get(party[i].species).baseSpecies).hp;
    const cur = await page.$eval(`.t-ourhp[data-i="${k}"]`, (x: any) => x.value);
    if (String(hp) !== cur) await fill(`.t-ourhp[data-i="${k}"]`, String(hp));
  }
  // ターンの後の場のポケモン（両方）は、予想と違うときだけ選び直す
  if (String(ourActive) !== await page.$eval('#t-ouractive', (x: any) => x.value)) await select('#t-ouractive', String(ourActive));
  const pct = shownPercent(s1.hp, s1.maxhp);
  if (String(oppActive6) !== await page.$eval('#t-oppactive', (x: any) => x.value)) await select('#t-oppactive', String(oppActive6));
  if (String(pct) !== await page.$eval('#t-opphp', (x: any) => x.value)) await fill('#t-opphp', String(pct));
  // 場から下がった相手のポケモンの HP（倒れたら0）
  for (const el of await page.$$('input.t-oppother')) {
    const i = Number(await el.getAttribute('data-i'));
    const p = b.sides[1].pokemon.find((q: any) => team.mons.findIndex((m: any) => dex.species.get(m.species).baseSpecies === q.baseSpecies.baseSpecies) === i);
    if (p && String(shownPercent(p.hp, p.maxhp)) !== await el.inputValue()) await fill(`input.t-oppother[data-i="${i}"]`, String(shownPercent(p.hp, p.maxhp)));
  }
  // 状態異常（予想が入っている。違うときだけ直す）
  if ((s0.status || '') !== await page.$eval('#t-ourstatus', (x: any) => x.value)) await select('#t-ourstatus', s0.status || '');
  if ((s1.status || '') !== await page.$eval('#t-oppstatus', (x: any) => x.value)) await select('#t-oppstatus', s1.status || '');
  // SEENITEM=1：1ターン目に、相手の場のポケモンの本当の持ち物を「見えただけの相手の持ち物」の欄に入れる（2026-12-02 足した欄の確かめ）
  const seenItem = process.env.SEENITEM && t === 0 && s1.item ? J('items', s1.item) : '';
  if (seenItem) { await openDetails(); await fill('#t-oppitemseen', seenItem); }
  const turnOps = ops;
  const fixes = ops - opsBeforeFix;
  await page.click('#t-record');
  const ms2 = await waitResult();
  // 記録した HP が、本当のポケモンごとの HP と一致するか（画面の並びとポケモンの番号を取り違えていないか）
  const recHps = await page.evaluate(() => { const d = (window as any).__battle.doc; return d.turns[d.turns.length - 1].input.after.ourHps; });
  if (seenItem) {
    const got = await page.evaluate(() => { const d = (window as any).__battle.doc; return d.turns[d.turns.length - 1].input.oppItemSeen ?? null; });
    seenCheck = got === toID(s1.item) || got === dex.items.get(s1.item).name ? `合格：見えただけの相手の持ち物（${seenItem}）が対戦記録に残った（${got}）` : `不合格：見えただけの相手の持ち物が記録に残らない（${got}）`;
  }
  const trueHps = ourIdx.map(i => b.sides[0].pokemon.find((p: any) => p.baseSpecies.baseSpecies === dex.species.get(party[i].species).baseSpecies).hp);
  if (JSON.stringify(recHps) !== JSON.stringify(trueHps)) { hpMismatch++; console.log(`ターン${t + 1}：記録した HP ${JSON.stringify(recHps)} ／ 本当 ${JSON.stringify(trueHps)}`); }
  results.push({ turn: t + 1, ms: ms2, ops: turnOps + 1, fixes, predMs, top: await page.$$eval('#result tr td strong', (xs: any[]) => xs.map(x => x.textContent)), time: (await page.textContent('#r-time'))?.split('。')[0] });
  // 画面に出したおすすめが、対戦記録（このブラウザの今の対戦）に残っているか
  const rec = await page.evaluate(() => { const d = JSON.parse(localStorage.getItem('champions.currentBattle')!); return (d.recs ?? []).find((x: any) => x.step === d.turns.length) ?? null; });
  if (!rec) recMissing++;
  else if (JSON.stringify(rec.top.map((x: any) => x.label.replace('（効果なし）', ''))) !== JSON.stringify(results[results.length - 1].top)) { recBad++; console.log(`ターン${t + 1}：記録のおすすめ ${JSON.stringify(rec.top.map((x: any) => x.label))} ／ 画面 ${JSON.stringify(results[results.length - 1].top)}`); }
  // 3ターン目の後で読み込み直す
  if (t === 2) {
    const before = await page.evaluate(() => JSON.stringify((window as any).__battle.view.pos));
    console.log('読み込み直す前', await page.evaluate(() => JSON.stringify({ turns: (window as any).__battle.doc.turns.length, vt: (window as any).__battle.view.turn, ls: JSON.parse(localStorage.getItem('champions.currentBattle')!).turns.length })));
    await page.reload();
    await waitResult();
    const after = await page.evaluate(() => JSON.stringify((window as any).__battle.view.pos));
    console.log('読み込み直した後', await page.evaluate(() => JSON.stringify({ turns: (window as any).__battle.doc.turns.length, vt: (window as any).__battle.view.turn })));
    console.log(before === after ? '合格：読み込み直しても、記録から同じ盤面に戻った' : '不合格：読み込み直すと盤面が変わった');
    if (before !== after) {
      const A = JSON.parse(before), B = JSON.parse(after);
      const walk = (a: any, b: any, path: string) => {
        if (JSON.stringify(a) === JSON.stringify(b)) return;
        if (a && b && typeof a === 'object' && typeof b === 'object') { for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) walk(a[k], b[k], path + '.' + k); return; }
        console.log('  違い', path, JSON.stringify(a), '→', JSON.stringify(b));
      };
      walk(A, B, 'pos');
    }
  }
}
await page.screenshot({ path: '.build/battle.png', fullPage: true });
// 保存せずに終える：確認を受けると、準備の画面に戻り、ブラウザの今の対戦の記録が消え、保存した記録（champions.logs）は増えない
page.once('dialog', (d: any) => d.accept());
const logsBefore = await page.evaluate(() => JSON.parse(localStorage.getItem('champions.logs') ?? '[]').length);
await page.click('#b-discard');
await page.waitForSelector('#s-start', { timeout: 10000 });
const discard = await page.evaluate(() => ({ battle: localStorage.getItem('champions.currentBattle'), logs: JSON.parse(localStorage.getItem('champions.logs') ?? '[]').length, text: document.body.innerText.includes('保存せずに終えました') }));
console.log(`${discard.battle === null && discard.logs === logsBefore && discard.text ? '合格' : '不合格'}：保存せずに終えると、準備の画面に戻り、今の対戦の記録が消え、保存した記録は増えない ${JSON.stringify(discard)}`);
await browser.close();
try { process.kill(-server.pid!); } catch { /* もう止まっている */ }
for (const r of results) console.log(`ターン${r.turn}：上位 ${r.top.join(' ／ ')}（${r.top.length}手）、記録→表示 ${(r.ms / 1000).toFixed(1)}秒、操作 ${r.ops}回${r.fixes !== undefined ? `（うち予想を直した ${r.fixes}回、予想まで ${((r.predMs ?? 0) / 1000).toFixed(1)}秒）` : ''}${r.time ? `（画面の表示：${r.time}）` : ''}`);
console.log(`準備の操作 ${setupOps}回`);
console.log(`${hpMismatch === 0 ? '合格' : '不合格'}：記録したこちらの HP が、毎ターン本当のポケモンごとの HP と一致した（ずれたターン ${hpMismatch}）`);
const allThree = results.every(r => r.top.length >= 2);
const inTime = results.filter(r => r.turn > 0).every(r => r.ms <= SECS * 1000);
console.log(`${inTime ? '合格' : '不合格'}：毎ターン、「記録して計算」から表示まで ${SECS}秒以内`);
console.log(`${allThree ? '合格' : '不合格'}：毎ターン、上位の手が出た`);
console.log(`${!recMissing && !recBad ? '合格' : '不合格'}：毎ターン、画面のおすすめが対戦記録に残った（ない ${recMissing}、画面と違う ${recBad}）`);
if (process.env.SEENITEM) console.log(seenCheck || '不合格：見えただけの相手の持ち物を入れられなかった');
console.log(`${errors.length ? '不合格' : '合格'}：ページのエラー ${errors.length}件`, errors.slice(0, 3));
writeFileSync('.build/battle-e2e.json', JSON.stringify({ results, setupOps, errors }, null, 1));
process.exitCode = allThree && !errors.length ? 0 : 1;
