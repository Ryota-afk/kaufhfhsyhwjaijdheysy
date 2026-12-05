// OS-4b の実験の手伝い（tools/select/hidden-compare.ts）：渡された1試合を打って、こちら（p1、パーティ）の勝ち 1・負け 0・決着なし 0.5 を返す。
// mode 'perfect'：今の表の試合（src/select/cell.ts の playCell。両者が相手の型を全部知っている。死に出しは探索）
// mode 'hidden'：相手の型が見えない前提の試合（src/learn/duel.ts の playDuel。見えたものから推定し、仮の型で探索。死に出しも探索）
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

// 記録を作る写し（本当の対戦と記録係）と、速さの層を当てた写し（探索と、今の表の試合）を分ける
const PS = loadShowdown(), FAST = loadShowdownCopy();
if (PS.Battle === FAST.Battle) throw new Error('Showdown の写しが分かれていません');
applySpeedLayer(FAST, FAST.Battle, FORMAT);
const clone = makeCloner(FAST.Dex.forFormat(FORMAT), FAST.Pokemon);
const json = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
// 推定の最初の確率は、上位構築のデータだけ（対戦記録の割合・見つけた構築の使われ方は、実験の途中で書き換わるので混ぜない。設定の比べと同じ）
const Analyzer = makeAnalyzer(PS, FORMAT, json('data/priors/sets.json'), json('data/seed/teams_m7.json'), json('data/seed/selections_m7.json'));
const env = { dex: PS.Dex.forFormat(FORMAT), Runner: makeRunner(PS, FORMAT), FastRunner: makeRunner(FAST, FORMAT), clone, Analyzer };

parentPort!.on('message', (m: any) => {
  try {
    let y: number, errors = 0;
    if (m.mode === 'perfect') y = playCell(FAST, FORMAT, clone, m.ours, m.theirs, m.r, m.c, m.iters, m.seed);
    else {
      const res = playDuel(env, {
        teams: [{ mons: m.ours.map((x: any) => ({ ...x, jp: x.species })) }, { mons: m.theirs.map((x: any) => ({ ...x, jp: x.species })) }],
        idx: [pickOf(m.r).order, pickOf(m.c).order], settings: [DEFAULT_SETTINGS, DEFAULT_SETTINGS], iters: m.iters, seed: m.seed, faint: 'search',
      });
      y = res.winner === null ? 0.5 : res.winner === 0 ? 1 : 0;
      errors = res.errors.length;
    }
    parentPort!.postMessage({ id: m.id, y, errors });
  } catch (e: any) { parentPort!.postMessage({ id: m.id, error: String(e?.message ?? e) }); }
});
parentPort!.postMessage({ ready: true });
