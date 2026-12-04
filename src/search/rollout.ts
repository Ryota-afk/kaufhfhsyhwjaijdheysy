// 最後まで読む探索（2026-12-04 利用者の承認「段階1を進めてよろしい」。docs/plan.md の R-1〜R-3）。
// 今の探索（mcts.ts）との違い：
//  1. 相手の型：仮の盤面（相手の型と控えを推定から引いたもの）を多数受け取り、探索1回ごとに1つ使う。木は1本を共有する。
//     相手の手は、技の名前・ポケモンの名前でそろえる（型ごとに技の並びや控えの並びが違っても、同じ手として数える）。
//     型によって選べない手があるので、手ごとに「選べた回数」を数えて広げ方の式に使う（情報集合のモンテカルロ木探索の考え方）。
//  2. 読む長さ：木の先は、決着まで対戦させ、勝ち（1）・負け（0）で数える。途中の手は「見込みのダメージが大きい技」（eps の割合で無作為）。
//  3. 乱数：複製した盤面は乱数の状態まで写すので、そのままだと同じ盤面から何回試しても急所・命中・ダメージの乱数が同じになる。
//     探索1回ごとに乱数の種を引き直す。
//  4. 計算量：時間に比例する量（ターン・複製・途中の手の決め方を、測った重みで足したもの）で区切れる（maxCost）。
import { legalChoices, step, evaluate, type ActionStat, type JointStat, type SearchResult } from './mcts.ts';

export interface RolloutOptions {
  timeMs: number;
  maxIters?: number;
  maxCost?: number;          // 計算量の上限（重みは COST）
  c?: number;                // 広げ方の定数
  eps?: number;              // 最後まで打つ間に、無作為に手を選ぶ割合
  maxTurns?: number;         // 根元から数えたターンの上限（超えたら手作りの評価で止める）
  rand?: () => number;
}

/**
 * 計算量の重み（ターン1つを1とする）。2026-12-04 に実際の対戦の4局面で測った値（.build/probe-rollout.ts）：
 * 複製 0.14〜0.37、手の決め方 0.014〜0.022、盤面作り 1.2〜2.3。
 * clone：盤面の複製1回、policy：最後まで打つ間の手の決め方1回（両者で2回）、root：仮の盤面を1つ作る。
 * 同じ4局面で、計算量 20000 の時間は、今の探索（mcts.ts）の 8000回とほぼ同じだった（14.4〜15.9秒 と 13.9〜16.0秒）。
 */
export const COST = { turn: 1, clone: 0.25, policy: 0.02, root: 1.8 };
/** 今の探索の1回に当たる計算量（上の測定から：20000 ÷ 8000）。比べで両者の計算時間をそろえるのに使う。 */
export const COST_PER_ITER = 2.5;

interface Stat { n: number; w: number; a: number }
interface Node {
  n: number;
  stats: [Map<string, Stat>, Map<string, Stat>];
  children: Map<string, Node>;
  joint?: Map<string, { n: number; w: number }>;
}
const newNode = (): Node => ({ n: 0, stats: [new Map(), new Map()], children: new Map() });
const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * 選び方の文字列を、型によらない名前にする（相手 p2 用）。
 * 「move 2」→「move ムーンフォースのid」、「switch 3」→「switch 種族のid」、交代技の交代先も同じ。
 */
export function canonical(b: any, si: number, choice: string): string {
  if (!choice || choice === 'pass' || choice === 'default') return choice;
  const side = b.sides[si];
  const sw = (k: string) => 'switch ' + toID(side.pokemon[Number(k) - 1]?.set?.species ?? side.pokemon[Number(k) - 1]?.species?.name ?? k);
  const [main, after] = choice.split('>');
  const parts = main.split(' ');
  let out: string;
  if (parts[0] === 'switch') out = sw(parts[1]);
  else {
    const mv = side.activeRequest?.active?.[0]?.moves?.[Number(parts[1]) - 1]?.id ?? parts[1];
    out = 'move ' + mv + (parts[2] === 'mega' ? ' mega' : '');
  }
  if (after) out += '>' + sw(after.split(' ')[1]);
  return out;
}

const boostMul = (x: number) => x >= 0 ? (2 + x) / 2 : 2 / (2 - x);
// 技を受けない特性・持ち物（見込みのダメージを0にする）
const ABSORB: Record<string, string[]> = {
  Ground: ['levitate', 'eartheater'], Electric: ['voltabsorb', 'lightningrod', 'motordrive'], Water: ['waterabsorb', 'stormdrain', 'dryskin'],
  Fire: ['flashfire', 'wellbakedbody'], Grass: ['sapsipper'],
};

/** 見込みのダメージ：相手の今のHPのうち、削れる割合（1が上限）。変化技は0。 */
export function damageScore(b: any, user: any, target: any, moveId: string): number {
  if (!user || !target || target.fainted) return 0;
  const mv = b.dex.moves.get(moveId);
  if (!mv || mv.category === 'Status' || mv.ohko) return 0;
  const type = mv.type;
  if (!b.dex.getImmunity(type, target)) return 0;
  if (ABSORB[type]?.includes(target.ability)) return 0;
  if (type === 'Ground' && target.item === 'airballoon') return 0;
  let dmg: number;
  if (mv.damage === 'level') dmg = user.level;
  else if (typeof mv.damage === 'number') dmg = mv.damage;
  else {
    const bp = mv.basePower || 60;
    const phys = mv.category === 'Physical';
    const atk = (phys ? user.storedStats.atk * boostMul(user.boosts.atk) : user.storedStats.spa * boostMul(user.boosts.spa)) * (phys && user.status === 'brn' ? 0.5 : 1);
    const def = phys ? target.storedStats.def * boostMul(target.boosts.def) : target.storedStats.spd * boostMul(target.boosts.spd);
    dmg = ((2 * user.level / 5 + 2) * bp * atk / Math.max(1, def) / 50 + 2) * 0.925;
    if (user.hasType(type)) dmg *= 1.5;
    dmg *= 2 ** b.dex.getEffectiveness(type, target);
    const hits = Array.isArray(mv.multihit) ? (user.ability === 'skilllink' ? mv.multihit[1] : 3) : (mv.multihit || 1);
    dmg *= hits;
  }
  const acc = mv.accuracy === true ? 1 : mv.accuracy / 100;
  let s = Math.min(1, dmg / Math.max(1, target.hp)) * acc;
  if (mv.selfdestruct) s *= 0.3;
  // 倒せる見込みなら、先制技を少しだけ選びやすく
  if (s >= 0.95 && mv.priority > 0) s += 0.05;
  return s;
}

/** 最後まで打つ間の手（側 si）。選べる手の文字列から選ぶ。 */
export function policyChoice(b: any, si: number, rand: () => number, eps: number): string {
  const side = b.sides[si];
  const opts = legalChoices(side);
  if (opts.length === 1) return opts[0];
  if (rand() < eps) { const c = opts[Math.floor(rand() * opts.length)]; return c.split('>')[0]; }
  const foe = b.sides[1 - si].active[0];
  const req = side.activeRequest;
  // 交代しか選べない（倒れた後・交代技の後）：相手に一番ダメージを与えられそうなポケモン
  if (req?.forceSwitch) {
    let best = opts[0], bestV = -1;
    for (const o of opts) {
      if (!o.startsWith('switch')) continue;
      const p = side.pokemon[Number(o.split(' ')[1]) - 1];
      let v = 0;
      for (const ms of p?.moveSlots ?? []) v = Math.max(v, damageScore(b, p, foe, ms.id));
      v += 0.2 * p.hp / p.maxhp;
      if (v > bestV) { bestV = v; best = o; }
    }
    return best;
  }
  const me = side.active[0];
  let best = '', bestV = -1;
  for (const o of opts) {
    if (!o.startsWith('move')) continue;
    const main = o.split('>')[0];
    const [, k, mega] = main.split(' ');
    const id = req.active[0].moves[Number(k) - 1]?.id;
    let v = damageScore(b, me, foe, id);
    if (mega) v += 0.01;   // メガシンカできるならする
    if (v > bestV) { bestV = v; best = main; }
  }
  if (!best || bestV <= 0) { const c = opts[Math.floor(rand() * opts.length)]; return c.split('>')[0]; }
  return best;
}

/** 決着まで打つ。p1 から見た値（勝ち1・負け0・引き分け0.5、上限で止めたら手作りの評価）と、進めたターン数・手を決めた回数。 */
function playout(b: any, rand: () => number, eps: number, turnsLeft: number) {
  let turns = 0, policies = 0;
  while (!b.ended && turns < turnsLeft) {
    if (b.requestState === 'switch') {
      // 倒れた後の交代だけが残っている（木の中で止めたところから）
      let chose = false;
      for (const [si, side] of b.sides.entries()) {
        const req = side.activeRequest;
        if (req && !req.wait && req.forceSwitch) { b.choose(side.id, policyChoice(b, si, rand, eps)); policies++; chose = true; }
      }
      if (!chose) break;
      continue;
    }
    const c0 = policyChoice(b, 0, rand, eps), c1 = policyChoice(b, 1, rand, eps);
    policies += 2;
    if (c0) b.choose('p1', c0);
    if (c1) b.choose('p2', c1);
    // 交代技の後や倒れた後の交代
    for (let guard = 0; guard < 6 && !b.ended && b.requestState === 'switch'; guard++) {
      let chose = false;
      for (const [si, side] of b.sides.entries()) {
        const req = side.activeRequest;
        if (!req || req.wait || !req.forceSwitch) continue;
        b.choose(side.id, policyChoice(b, si, rand, eps)); policies++; chose = true;
      }
      if (!chose) break;
    }
    turns++;
  }
  const v = b.ended ? (b.winner === b.sides[0].name ? 1 : b.winner === b.sides[1].name ? 0 : 0.5) : evaluate(b);
  return { v, turns, policies, capped: !b.ended };
}

function pick(node: Node, side: 0 | 1, keys: string[], c: number, rand: () => number): string {
  const stats = node.stats[side];
  for (const k of keys) { const s = stats.get(k); if (s) s.a++; else stats.set(k, { n: 0, w: 0, a: 1 }); }
  if (keys.length === 1) return keys[0];
  const unvisited = keys.filter(k => !stats.get(k)!.n);
  if (unvisited.length) return unvisited[Math.floor(rand() * unvisited.length)];
  let best = keys[0], bestV = -Infinity;
  for (const k of keys) {
    const s = stats.get(k)!;
    const mean = side === 0 ? s.w / s.n : 1 - s.w / s.n;
    const v = mean + c * Math.sqrt(Math.log(s.a) / s.n);
    if (v > bestV) { bestV = v; best = k; }
  }
  return best;
}

/** 乱数の種を引き直す（Showdown の Gen5 の乱数：16ビット4つ）。 */
function reseed(b: any, rand: () => number) {
  const r = b.prng?.rng;
  if (r && Array.isArray(r.seed)) r.seed = [0, 0, 0, 0].map(() => Math.floor(rand() * 65536));
}

export interface RolloutResult extends SearchResult { cost: number; cappedRate: number; avgTurns: number }

/**
 * roots：仮の盤面ごとの Showdown の Battle（p1 がこちら）。探索1回ごとに順番に1つ使う。
 * 戻り値は mcts.ts の search と同じ形（ours はこちらの選び方の文字列、theirs は型によらない名前。w はどちらも p1 から見た勝ちの合計）。
 */
export function searchRollout(roots: any[], clone: (b: any) => any, opt: RolloutOptions): RolloutResult {
  const c = opt.c ?? 0.7, eps = opt.eps ?? 0.1, rand = opt.rand ?? Math.random, maxTurns = opt.maxTurns ?? 60;
  const tree = newNode();
  const perRoot = roots.map(() => 0);
  const deadline = performance.now() + opt.timeMs;
  let iters = 0, cost = 0, capped = 0, turnSum = 0;
  while (iters < (opt.maxIters ?? Infinity) && cost < (opt.maxCost ?? Infinity)) {
    if ((iters & 7) === 0 && performance.now() > deadline) break;
    const r = iters % roots.length;
    const b = clone(roots[r]); cost += COST.clone;
    reseed(b, rand);
    let node = tree;
    const path: [Node, string, string][] = [];
    let value: number | null = null;
    let turns = 0;
    for (;;) {
      if (b.ended) { value = b.winner === b.sides[0].name ? 1 : b.winner === b.sides[1].name ? 0 : 0.5; break; }
      const switchNode = b.requestState === 'switch';
      const raw0 = legalChoices(b.sides[0]), raw1 = legalChoices(b.sides[1]);
      const map1 = new Map(raw1.map(x => [canonical(b, 1, x), x]));
      const k0 = pick(node, 0, raw0, c, rand), k1 = pick(node, 1, [...map1.keys()], c, rand);
      path.push([node, k0, k1]);
      step(b, k0, map1.get(k1)!, rand, true);
      if (!switchNode) { turns++; cost += COST.turn; }
      const key = k0 + '|' + k1;
      let child = node.children.get(key);
      if (!child) {
        child = newNode(); node.children.set(key, child);
        const p = playout(b, rand, eps, Math.max(0, maxTurns - turns));
        cost += p.turns * COST.turn + p.policies * COST.policy;
        turns += p.turns; if (p.capped) capped++;
        value = p.v; break;
      }
      node = child;
    }
    turnSum += turns;
    if (path.length) {
      const [rt, a0, a1] = path[0]; const k = a0 + '|' + a1;
      const m = rt.joint ?? (rt.joint = new Map()); const x = m.get(k) ?? { n: 0, w: 0 }; x.n++; x.w += value!; m.set(k, x);
    }
    for (const [nd, a0, a1] of path) {
      nd.n++;
      const s0 = nd.stats[0].get(a0)!; s0.n++; s0.w += value!;
      const s1 = nd.stats[1].get(a1)!; s1.n++; s1.w += value!;
    }
    perRoot[r]++;
    iters++;
  }
  const out = (side: 0 | 1): ActionStat[] => [...tree.stats[side].entries()].filter(([, s]) => s.n > 0)
    .map(([choice, s]) => ({ choice, n: s.n, w: s.w })).sort((x, y) => y.n - x.n);
  const joint: JointStat[] = [...(tree.joint ?? new Map()).entries()].map(([k, s]) => { const [a0, a1] = k.split('|'); return { a0, a1, n: s.n, w: s.w }; });
  return { iters, perRoot, ours: out(0), theirs: out(1), joint, cost, cappedRate: iters ? capped / iters : 0, avgTurns: iters ? turnSum / iters : 0 };
}
