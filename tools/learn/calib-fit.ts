// 表示の勝率の補正を当てはめる：p' = 1/(1+exp(-(a*logit(p)+b)))。材料は tools/learn/calib-run.ts の出力。
// 試合単位の5分割の交差検証で、外れの大きさ（ブライアースコア＝(勝率−勝ち負け)^2 の平均）が補正で減るかを見る。
// 減り方の95%の幅（試合単位で引き直して3000回）が0より上なら「採用」。--write で data/learn/calibration.json に書く。
// 今の探索の設定（data/learn/settings.json）と同じ設定で打った試合だけを使う（設定が変われば勝率の偏りも変わるため）。
// 探索の回数でも勝率の偏りが変わるので、--iters（既定 20000。サイトの i5-5300・25秒に近い）の試合だけを使う。
// 使い方：npx tsx tools/learn/calib-fit.ts [--write] [--iters 20000] <記録ファイル...>
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { DEFAULT_SETTINGS } from '../../src/learn/decide.ts';

const keyOf = (o: Record<string, unknown>) => JSON.stringify(Object.keys(o).sort().filter(k => o[k] !== undefined).map(k => [k, o[k]]));
const current = keyOf({ ...DEFAULT_SETTINGS, ...(JSON.parse(readFileSync('data/learn/settings.json', 'utf8')).settings ?? {}) });
let skipped = 0;

const write = process.argv.includes('--write');
const ai = process.argv.indexOf('--iters'); const ITERS = ai > 0 ? Number(process.argv[ai + 1]) : 20000;
const files = process.argv.slice(2).filter((x, i, a) => x !== '--write' && x !== '--iters' && a[i - 1] !== '--iters');
const clamp = (p: number) => Math.min(0.999, Math.max(0.001, p));
const lg = (p: number) => Math.log(p / (1 - p)); const sg = (z: number) => 1 / (1 + Math.exp(-z));
type Row = [number, number];
const byMode = new Map<string, { games: Row[][]; iters: Set<number> }>();
for (const f of files) for (const line of readFileSync(f, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  const r = JSON.parse(line.startsWith('REC ') ? line.slice(4) : line);
  if (r.winner === null || r.winner === undefined || !r.est) continue;
  if (keyOf({ ...DEFAULT_SETTINGS, ...(r.settings ?? {}) }) !== current || r.iters !== ITERS) { skipped++; continue; }
  const mode = r.mode ?? 'depth';
  const m = byMode.get(mode) ?? { games: [], iters: new Set() }; byMode.set(mode, m);
  if (r.iters) m.iters.add(r.iters);
  // 手を選ぶ場面（倒れた後の交代先ではない）で、読み合いの値が出たものだけ
  m.games.push(r.est.filter((e: any) => e.req === 'move' && e.eq !== null && e.eq !== undefined).map((e: any) => [clamp(e.eq), r.winner === e.s ? 1 : 0] as Row));
}
function fit(rows: Row[]): [number, number] {
  let a = 1, b = 0;
  for (let k = 0; k < 3000; k++) {
    let ga = 0, gb = 0;
    for (const [p, y] of rows) { const q = sg(a * lg(p) + b); ga += (q - y) * lg(p); gb += q - y; }
    a -= 0.5 * ga / rows.length; b -= 0.5 * gb / rows.length;
  }
  return [a, b];
}
if (skipped) console.log(`今の探索の設定と違う、または探索の回数が ${ITERS} でない試合 ${skipped} は使わない`);
let seed = 3; const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
const outFile = 'data/learn/calibration.json';
const result: any = existsSync(outFile) ? JSON.parse(readFileSync(outFile, 'utf8')) : {};
for (const [mode, { games, iters }] of byMode) {
  const all = games.flat();
  if (games.length < 10) { console.log(`${mode}：試合が ${games.length} しかないので当てはめない（10以上）`); continue; }
  const [a, b] = fit(all);
  console.log(`${mode}：a=${a.toFixed(3)} b=${b.toFixed(3)}（${games.length}試合 ${all.length}手、探索の回数 ${[...iters].join('・')}）`);
  console.log('  ' + [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9].map(p => `${Math.round(p * 100)}%→${Math.round(sg(a * lg(p) + b) * 100)}%`).join('  '));
  // 試合単位の5分割の交差検証
  const idx = games.map((_, i) => i).sort(() => rnd() - 0.5); const K = 5;
  const per: [number, number][] = []; let br0 = 0, br1 = 0, n = 0;
  for (let k = 0; k < K; k++) {
    const te = idx.filter((_, j) => j % K === k), teSet = new Set(te);
    const [ak, bk] = fit(idx.filter(i => !teSet.has(i)).flatMap(i => games[i]));
    for (const i of te) {
      let d = 0;
      for (const [p, y] of games[i]) { const e0 = (p - y) ** 2, e1 = (sg(ak * lg(p) + bk) - y) ** 2; br0 += e0; br1 += e1; n++; d += e0 - e1; }
      per.push([d, games[i].length]);
    }
  }
  const bs: number[] = [];
  for (let t = 0; t < 3000; t++) { let s = 0, m = 0; for (let j = 0; j < per.length; j++) { const x = per[Math.floor(rnd() * per.length)]; s += x[0]; m += x[1]; } bs.push(m ? s / m : 0); }
  bs.sort((x, y) => x - y);
  const lo = bs[Math.floor(0.025 * bs.length)], hi = bs[Math.floor(0.975 * bs.length)];
  const adopted = lo > 0 && a > 0;
  console.log(`  外れの大きさ（交差検証）：補正なし ${(br0 / n).toFixed(4)} → 補正あり ${(br1 / n).toFixed(4)}。減り方の95%の幅 ${lo.toFixed(4)}〜${hi.toFixed(4)} → ${adopted ? '採用' : '不採用（幅が0をまたぐ）'}`);
  result[mode] = { a: +a.toFixed(4), b: +b.toFixed(4), adopted, games: games.length, moves: all.length, iters: [...iters], brierBefore: +(br0 / n).toFixed(4), brierAfter: +(br1 / n).toFixed(4), ci95: [+lo.toFixed(4), +hi.toFixed(4)], fittedAt: new Date().toISOString().slice(0, 10) };
}
if (write) { writeFileSync(outFile, JSON.stringify(result, null, 1) + '\n'); console.log(`${outFile} に書いた`); }
