// AIどうしの1試合（設定の比べ用）。両者とも、自分の画面に見えることだけを記録係に入れて相手の型を推定し、
// 仮の盤面を settings.dets 個作って、1手ごとに iters 回だけ探索して手を選ぶ（サイトの対戦中の判断と同じ流れ）。
// 倒れた後の交代先は、Showdown の盤面の並びの若い番号（両者同じ）。
import { search, equilibriumStats } from '../search/mcts.ts';
import { solveMatrix } from '../select/solve.ts';
import { searchRollout, COST, COST_PER_ITER } from '../search/rollout.ts';
import { sideTurnInput, revealFoe, shownFoe, foeBeforeOf, illusionTurn, type SideView } from './viewer.ts';
import { remapIllusion } from '../battle/illusion.ts';
import type { SearchSettings } from './decide.ts';
import type { Action, Position, StatusID } from '../engine/position.ts';

// dex・Runner・Analyzer は記録を作る Showdown、FastRunner・clone は速さの層を当てた別の写しの Showdown（探索用）
export interface DuelEnv { dex: any; Runner: any; FastRunner: any; clone: (b: any) => any; Analyzer: any }
export interface DuelSpec {
  teams: [any, any];                 // 両者の構築（teams_m7.json の1件）
  idx: [number[], number[]];         // 両者の選出（構築の番号3つ、先頭が先発）
  settings: [SearchSettings, SearchSettings];
  iters: number;
  seed: number;
  recordEst?: boolean;               // 手ごとに、選んだ手の勝率（読み合いの値）を残す（表示の勝率の補正用。tools/learn/calib-run.ts）
}
export interface EstRecord { s: number; t: number; wr: number; eq: number | null; req: string; legal: number }
export interface DuelResult { winner: 0 | 1 | null; turns: number; errors: string[]; ms: number; est?: EstRecord[] }

const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const setOf = (m: any) => ({ species: m.species, item: toID(m.item), ability: toID(m.ability), nature: m.nature, evs: m.evs, moves: m.moves.map(toID) });

export function playDuel(env: DuelEnv, d: DuelSpec): DuelResult {
  const t0 = Date.now();
  const { dex, Runner, FastRunner, clone, Analyzer } = env;
  let st = (d.seed >>> 0) || 1;
  const rand = () => { st = (st * 1664525 + 1013904223) >>> 0; return st / 4294967296; };
  const sets = [0, 1].map(s => d.idx[s].map(i => setOf(d.teams[s].mons[i])));
  const pos: Position = { sides: [0, 1].map(s => ({ mons: sets[s].map(x => ({ set: x, hp: 999, status: '' as StatusID })), active: 0 })) as any };
  const truth = new Runner(pos, d.seed, true);
  const b = truth.battle;
  const errors: string[] = [];
  const est: EstRecord[] = []; let curTurn = 0;
  const views: SideView[] = [0, 1].map(s => ({ side: s as 0 | 1, mySets: sets[s], foeSpecies: d.teams[1 - s].mons.map((m: any) => dex.species.get(m.species).name), foeIdx: d.idx[1 - s] }));
  const setups = [0, 1].map(s => ({ ours: sets[s], ourLead: 0, oppSpecies: views[s].foeSpecies, ourTeamJa: d.teams[s].mons.map((m: any) => m.jp) }));
  const ans = setups.map(su => new Analyzer(su));
  // 記録（イリュージョンが解けたら書き換えて当て直すため）。先発は画面に見える姿（化けていれば化けた姿）
  const hist = [0, 1].map(() => ({ start: null as any, turns: [] as any[] }));
  [0, 1].forEach(s => {
    const fd = shownFoe(b, s as 0 | 1); const r = revealFoe(dex, b.log, s as 0 | 1, fd.species.name);
    hist[s].start = { oppLead: views[s].foeSpecies.findIndex((n: string) => dex.species.get(n).baseSpecies === fd.baseSpecies.baseSpecies), oppAbility: r.ability, oppItem: r.item ?? r.seen };
    ans[s].start(hist[s].start);
  });

  /** 側 s の手：推定から仮の盤面を作って探索し、いちばん回数の多い手。うまくいかなければ、選べる手から無作為に。 */
  const choose = (s: number): Action | null => {
    const legal: Action[] = truth.legalActions(s);
    if (!legal.length) return null;
    try {
      const dets: Position[] = ans[s].determinizations(d.settings[s].dets, rand);
      // 記録係の盤面は「こちらが p1」。p2 の側でも、そのまま p1 として探索する
      const roots = dets.map((p, k) => new FastRunner(p, (d.seed + k * 7919) >>> 0).battle);
      const ss = d.settings[s];
      // 最後まで読む探索は、今の探索の iters 回と同じ時間になる計算量で区切る（盤面作りの分を引く）
      const r = ss.mode === 'rollout'
        ? searchRollout(roots, clone, { timeMs: 1e9, maxCost: Math.max(COST_PER_ITER * 10, d.iters * COST_PER_ITER - roots.length * COST.root), c: ss.c, eps: ss.eps, rand })
        : search(roots, clone, { timeMs: 1e9, maxIters: d.iters, c: ss.c, depth: ss.depth, boost: ss.boost, rand });
      // 回数の多い順に見て、本当に選べる手のうち最初のもの（記録係が追っていない状態、例：アンコール・かなしばりで選べない手がある）
      const same = (x: any, y: any) => x.kind === y.kind && (x.kind === 'switch' ? x.to === y.to : x.slot === y.slot && !!x.mega === !!y.mega);
      const ranked = [...r.ours].filter(x => x.n > 0).sort((x, y) => y.n - x.n);
      if (!ranked.length) throw new Error('探索が手を返さなかった');
      if (d.recordEst) {
        // サイトに出す勝率と同じ「読み合いの値」（src/search/coordinator.ts）。解けなければ null
        let eq: number | null = null;
        try { const e = equilibriumStats(r.ours, r.theirs, r.joint, solveMatrix).find(x => x.choice === ranked[0].choice); if (e && e.n > 0) eq = e.w / e.n; } catch { /* null のまま */ }
        est.push({ s, t: curTurn, wr: ranked[0].w / ranked[0].n, eq, req: b.sides[s].requestState ?? '', legal: legal.length });
      }
      for (const [k, x] of ranked.entries()) {
        const want = ans[s].describe(x.choice);
        const hit = legal.find(y => same(y, want));
        // 交代技の手は、探索で決めた交代先も渡す（truth.play の交代先）
        if (hit && (want as any).pivotTo !== undefined) { const h: any = { ...hit, pivotTo: (want as any).pivotTo }; if (k > 0) errors.push(`側${s + 1}：いちばんの手は選べず、${k + 1}番目の手を打った`); return h; }
        if (hit) { if (k > 0) errors.push(`側${s + 1}：いちばんの手は選べず、${k + 1}番目の手を打った（探索の上位 ${ranked.slice(0, k).map(x => x.choice).join('、')}、選べる手 ${legal.map(x => JSON.stringify(x)).join('')}、本当の場 ${b.sides[s].active[0].species.name}（状態 ${Object.keys(b.sides[s].active[0].volatiles).join('・') || 'なし'}、持ち物 ${b.sides[s].active[0].item || 'なし'}、選べない技 ${b.sides[s].active[0].moveSlots.filter((m: any) => m.disabled).map((m: any) => m.id).join('・') || 'なし'}、PP ${b.sides[s].active[0].moveSlots.map((m: any) => m.pp).join('・')}）、記録係の場 ${ans[s].pos.sides[0].mons[ans[s].pos.sides[0].active].set.species}（状態 ${JSON.stringify(ans[s].pos.sides[0].mons[ans[s].pos.sides[0].active].vol ?? {})}、持ち物 ${ans[s].pos.sides[0].mons[ans[s].pos.sides[0].active].heldItem ?? ans[s].pos.sides[0].mons[ans[s].pos.sides[0].active].set.item}${ans[s].pos.sides[0].mons[ans[s].pos.sides[0].active].itemGone ? '（なくなった）' : ''}、最後の技 ${ans[s].pos.sides[0].mons[ans[s].pos.sides[0].active].lastMove ?? 'なし'}、PP ${(ans[s].pos.sides[0].mons[ans[s].pos.sides[0].active].pp ?? []).join('・')}））`); return hit; }
      }
      throw new Error('探索のどの手も選べない');
    } catch (e: any) {
      errors.push(`側${s + 1}：${e.message}`);
      return legal[Math.floor(rand() * legal.length)];
    }
  };

  let turns = 0;
  for (let t = 0; t < 60 && !b.ended; t++) {
    curTurn = t;
    const foeBefore = [b.sides[1].active[0], b.sides[0].active[0]];
    const befores = [foeBeforeOf(b, 0), foeBeforeOf(b, 1)];
    const from = b.log.length, turnBefore = b.turn;
    let a: (Action | null)[] = [choose(0), choose(1)];
    // 交代技の交代先は、探索で決めたものにする（前は番号のいちばん若いポケモンだった）
    truth.play(a[0], a[1], 6, [(a[0] as any)?.pivotTo ?? null, (a[1] as any)?.pivotTo ?? null]);
    // Showdown が受け付けずにターンが進まなかったら、選べる手から無作為に打ち直す
    for (let tries = 0; tries < 8 && b.turn === turnBefore && !b.ended; tries++) {
      errors.push('ターンが進まなかった');
      const l = [truth.legalActions(0), truth.legalActions(1)];
      a = l.map(x => x.length ? x[Math.floor(rand() * x.length)] : null);
      for (const sd of b.sides) if (sd.activeRequest && !sd.activeRequest.wait) sd.choice = { cantUndo: false, error: '', actions: [], forcedSwitchesLeft: 0, forcedPassesLeft: 0, switchIns: new Set(), zMove: false, mega: false, ultra: false, dynamax: false, terastallize: false };
      truth.play(a[0], a[1]);
    }
    if (b.turn === turnBefore && !b.ended) break;
    turns++;
    if (b.ended) break;
    const lines = (b.log as string[]).slice(from);
    for (const s of [0, 1]) {
      try {
        // イリュージョンが解けたら、記録を書き換えて当て直す（tools/learn/view-check.ts と同じ）
        const ill = illusionTurn(dex, lines, s as 0 | 1, befores[s], views[s].foeSpecies);
        if (ill.remapTo >= 0) {
          const dd = ans[s].oppOrder[ans[s].pos.sides[1].active];
          if (dd !== ill.remapTo) { remapIllusion(hist[s], dd, ill.remapTo); ans[s] = new Analyzer(setups[s]); ans[s].start(hist[s].start); for (const st of hist[s].turns) ans[s].record(st.input); }
        }
        const inp = sideTurnInput(dex, b, views[s], ill.lines, a[s], a[1 - s], foeBefore[s]);
        hist[s].turns.push({ input: inp });
        ans[s].record(inp);
      }
      catch (e: any) { errors.push(`側${s + 1} 記録係：${e.message}`); }
    }
  }
  const winner = !b.ended || !b.winner ? null : b.winner === b.sides[0].name ? 0 : 1;
  return { winner, turns, errors, ms: Date.now() - t0, ...(d.recordEst ? { est } : {}) };
}
