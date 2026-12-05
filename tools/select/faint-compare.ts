// 選出の表を作る試合で、死に出しを探索で選ぶAIと、無作為に選ぶAIを対戦させる（docs/plan.md の OS-4a）。
// 同じマス・同じ乱数の種で、探索で選ぶ側を p1 と p2 に1回ずつ入れ替えて打つ（先手・後手やマスの有利不利を打ち消す）。
// 結果は1組（2試合）ごとに JSONL で足していく：{ party, rank, r, c, seed, iters, a, b }（a：探索側が p1 の試合の探索側の勝ち、b：p2 の試合）。
// 使い方：npx tsx tools/select/faint-compare.ts <出力> [組の数=1000] [探索の回数=100] [種=1] [分数=0（0なら組の数まで）]
import { readFileSync, appendFileSync, readdirSync } from 'node:fs';
import { loadShowdown, FORMAT } from '../showdown/load.ts';
import { applySpeedLayer } from '../../src/engine/fast.ts';
import { makeCloner } from '../../src/engine/clone.ts';
import { playCell } from '../../src/select/cell.ts';
import { allowedRows } from '../../src/select/table.ts';

const OUT = process.argv[2];
const [PAIRS, ITERS, SEED, MINUTES] = [1000, 100, 1, 0].map((d, i) => Number(process.argv[3 + i] ?? d));
if (!OUT) { console.error('出力のファイル名がありません'); process.exit(1); }
const PS = loadShowdown(); applySpeedLayer(PS, PS.Battle, FORMAT);
const clone = makeCloner(PS.Dex.forFormat(FORMAT), PS.Pokemon);
const dex = PS.Dex.forFormat(FORMAT);
const isMega = (item: string) => !!dex.items.get(item ?? '').megaStone;
// こちら：保存してあるパーティ全部。相手：今のシーズン（M-8）の上位構築。こちらの行は表と同じくメガ1匹の組だけ
const parties = readdirSync('data/parties').filter(f => f.endsWith('.json') && f !== 'index.json').map(f => JSON.parse(readFileSync(`data/parties/${f}`, 'utf8')));
const teams = JSON.parse(readFileSync('data/seed/teams_m8.json', 'utf8')).filter((t: any) => t.mons.length === 6);
let st = SEED >>> 0 || 1; const rnd = () => { st = (st * 16807) % 2147483647; return st / 2147483647; };
const t0 = Date.now();
let done = 0, wins = 0, games = 0;
while (done < PAIRS && (!MINUTES || Date.now() - t0 < MINUTES * 60000)) {
  const party = parties[Math.floor(rnd() * parties.length)], team = teams[Math.floor(rnd() * teams.length)];
  const rows = allowedRows(i => isMega(party.mons[i]?.item)) ?? Array.from({ length: 60 }, (_, k) => k); // メガがいなければ全部の行
  const r = rows[Math.floor(rnd() * rows.length)], c = Math.floor(rnd() * 60);
  const seed = Math.floor(rnd() * 2 ** 31);
  // a：探索側が p1（こちら）。b：探索側が p2（相手）。どちらも「探索側の勝ち」で数える
  const a = playCell(PS, FORMAT, clone, party.mons, team.mons, r, c, ITERS, seed, ['search', 'random']);
  const b = 1 - playCell(PS, FORMAT, clone, party.mons, team.mons, r, c, ITERS, seed, ['random', 'search']);
  appendFileSync(OUT, JSON.stringify({ party: party.id, rank: team.rank, r, c, seed, iters: ITERS, a, b }) + '\n');
  done++; games += 2; wins += a + b;
  if (done % 10 === 0) console.log(`${done}組 ${games}試合 探索側の勝率 ${(wins / games).toFixed(3)} ${((Date.now() - t0) / 1000).toFixed(0)}秒`);
}
console.log(`終わり：${done}組 ${games}試合 探索側の勝率 ${(wins / games).toFixed(3)} ${((Date.now() - t0) / 1000).toFixed(0)}秒`);
