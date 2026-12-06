// 先回りの計算の手伝い：渡されたマスの試合を1つずつ打って返す（こちら p1 の勝ち 1・負け 0・決着なし 0.5）。
// play 'perfect'：両者が相手の型を全部知っている試合（src/select/cell.ts の playCell。死に出しも探索）
// play 'hidden'：相手の型が見えない前提の試合（src/learn/duel.ts の playDuel。見えたものから推定し、仮の型で探索。死に出しも探索）。
//   OS-4b の実験で採用（docs/plan.md）。tools/select/hidden-compare-worker.ts の 'hidden' と同じ打ち方
import { parentPort } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { loadShowdown, loadShowdownCopy, FORMAT } from '../showdown/load.ts';
import { applySpeedLayer } from '../../src/engine/fast.ts';
import { makeCloner } from '../../src/engine/clone.ts';
import { makeRunner } from '../../src/engine/runner.ts';
import { makeAnalyzer } from '../../src/battle/analyze.ts';
import { playDuel } from '../../src/learn/duel.ts';
import { playCell, pickOf } from '../../src/select/cell.ts';
import { DEFAULT_SETTINGS } from '../../src/learn/decide.ts';

// 探索と今の作り方の試合は、速さの層を当てた写しで打つ
const FAST = loadShowdownCopy(); applySpeedLayer(FAST, FAST.Battle, FORMAT);
const clone = makeCloner(FAST.Dex.forFormat(FORMAT), FAST.Pokemon);
// 見えない前提の試合：本当の対戦と記録係は、速さの層を当てない写しで打つ。初めて使うときに用意する
let env: any = null;
function hiddenEnv() {
  if (env) return env;
  const PS = loadShowdown();
  if (PS.Battle === FAST.Battle) throw new Error('Showdown の写しが分かれていません');
  const json = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
  // 推定の最初の確率は、上位構築のデータだけ（OS-4b の実験と同じ。対戦記録の割合などは途中で書き換わるので混ぜない）
  const Analyzer = makeAnalyzer(PS, FORMAT, json('data/priors/sets.json'), json('data/seed/teams_m7.json'), json('data/seed/selections_m7.json'));
  env = { dex: PS.Dex.forFormat(FORMAT), Runner: makeRunner(PS, FORMAT), FastRunner: makeRunner(FAST, FORMAT), clone, Analyzer };
  return env;
}
parentPort!.on('message', (m: any) => {
  try {
    let v: number, errors = 0;
    if (m.play === 'hidden') {
      const res = playDuel(hiddenEnv(), {
        teams: [{ mons: m.ours.map((x: any) => ({ ...x, jp: x.species })) }, { mons: m.theirs.map((x: any) => ({ ...x, jp: x.species })) }],
        idx: [pickOf(m.r).order, pickOf(m.c).order], settings: [DEFAULT_SETTINGS, DEFAULT_SETTINGS], iters: m.iters, seed: m.seed, faint: 'search',
      });
      v = res.winner === null ? 0.5 : res.winner === 0 ? 1 : 0;
      errors = res.errors.length;
    } else v = playCell(FAST, FORMAT, clone, m.ours, m.theirs, m.r, m.c, m.iters, m.seed);
    parentPort!.postMessage({ id: m.id, r: m.r, c: m.c, v, errors });
  } catch (e: any) {
    parentPort!.postMessage({ id: m.id, r: m.r, c: m.c, error: String(e?.message ?? e) });
  }
});
parentPort!.postMessage({ ready: true });
