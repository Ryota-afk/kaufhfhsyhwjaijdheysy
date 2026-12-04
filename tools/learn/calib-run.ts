// 表示の勝率の補正に使う試合を集める。今の探索の設定（data/learn/settings.json）どうしで対戦させ、
// 手ごとに「サイトに出す勝率（読み合いの値）」と、その側が最後に勝ったかを1行ずつ書く（JSON の行）。
// 使い方：npx tsx tools/learn/calib-run.ts <出力ファイル> [試合数=10] [探索の回数=20000] [種=1] [分数=0（0なら区切らない）]
// 分数を決めると、次の試合が区切りまでに終わりそうにないとき（それまでの1試合の最長の時間で見る）に止める
// 探索の回数の既定 20000 は、i5-5300 で25秒の計算のときの回数に近い値（サイトの表示と同じ条件にするため）
import { readFileSync, appendFileSync } from 'node:fs';
import { loadShowdown, loadShowdownCopy, FORMAT } from '../showdown/load.ts';
import { applySpeedLayer } from '../../src/engine/fast.ts';
import { makeCloner } from '../../src/engine/clone.ts';
import { makeRunner } from '../../src/engine/runner.ts';
import { makeAnalyzer } from '../../src/battle/analyze.ts';
import { playDuel } from '../../src/learn/duel.ts';
import { DEFAULT_SETTINGS } from '../../src/learn/decide.ts';
import { calibrationKey } from '../../src/search/calibrate.ts';

const out = process.argv[2];
if (!out) { console.error('出力ファイルを指定してください'); process.exit(1); }
const [N, ITERS, SEED, MINUTES] = [10, 20000, 1, 0].map((d, i) => Number(process.argv[3 + i] ?? d));
const tStart = Date.now(); let longest = 0;
const settings = { ...DEFAULT_SETTINGS, ...(JSON.parse(readFileSync('data/learn/settings.json', 'utf8')).settings ?? {}) };
const PS = loadShowdown(), FAST = loadShowdownCopy(); applySpeedLayer(FAST, FAST.Battle, FORMAT);
const dex = PS.Dex.forFormat(FORMAT);
const env = { dex, Runner: makeRunner(PS, FORMAT), FastRunner: makeRunner(FAST, FORMAT), clone: makeCloner(FAST.Dex.forFormat(FORMAT), FAST.Pokemon), Analyzer: makeAnalyzer(PS, FORMAT, JSON.parse(readFileSync('data/priors/sets.json', 'utf8')), JSON.parse(readFileSync('data/seed/teams_m7.json', 'utf8')), JSON.parse(readFileSync('data/seed/selections_m7.json', 'utf8'))) };
const teams = JSON.parse(readFileSync('data/seed/teams_m7.json', 'utf8'));
let st = SEED * 31 + 1; const rand = () => { st = (st * 16807) % 2147483647; return st / 2147483647; };
for (let g = 0; g < N; g++) {
  if (MINUTES > 0 && Date.now() - tStart + longest > MINUTES * 60000) { console.log(`区切りの${MINUTES}分に近いので止める（${g}試合）`); break; }
  const T: [any, any] = [teams[Math.floor(rand() * 50)], teams[Math.floor(rand() * 50)]];
  const pick = () => [0, 1, 2, 3, 4, 5].sort(() => rand() - 0.5).slice(0, 3);
  const r = playDuel(env, { teams: T, idx: [pick(), pick()], settings: [settings, settings], iters: ITERS, seed: SEED * 1000 + g + 1, recordEst: true });
  longest = Math.max(longest, r.ms);
  appendFileSync(out, JSON.stringify({ mode: calibrationKey(settings.mode), settings, iters: ITERS, seed: SEED, g, winner: r.winner, turns: r.turns, errs: r.errors.length, est: r.est }) + '\n');
  console.log(`試合${g}：勝ち ${r.winner === null ? '決着なし' : `p${r.winner + 1}`}、${r.turns}ターン、${(r.ms / 1000).toFixed(0)}秒`);
}
