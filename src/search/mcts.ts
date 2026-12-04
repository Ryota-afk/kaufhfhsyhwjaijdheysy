// 対戦中の判断：同時手番用のモンテカルロ木探索（DUCT：両者がそれぞれ自分の勝率で手を選ぶ）。
// 相手の見えない型は、呼び出し側が何通りか仮に決めた盤面（determinization）として渡す。盤面ごとに木を作り、根元の統計を足し合わせる。
// 盤面の良し悪しは、手作りの評価（evaluate）で測る。先読みは depth ターンまで。
// Showdown 本体（速さの層を当てたもの）と複製の関数を外から受け取る。
export interface SearchOptions {
  timeMs: number;          // この時間で打ち切る
  maxIters?: number;       // 回数の上限（テスト用）
  c?: number;              // 広げ方の定数（UCB1）。指示文の過去の実装の目安は0.7
  depth?: number;          // 先読みのターン数の上限
  boost?: number;          // 盤面の評価の、能力ランク1段階の重み（なければ 0.03）
  rand?: () => number;
}
export interface ActionStat { choice: string; n: number; w: number }
export interface JointStat { a0: string; a1: string; n: number; w: number }
export interface SearchResult { iters: number; perRoot: number[]; ours: ActionStat[]; theirs: ActionStat[]; joint: JointStat[] }

interface Stat { n: number; w: number }
interface Node {
  n: number;
  joint?: Map<string, Stat>;   // 根元だけ：両者の手の組ごとの統計（p1 から見た値）
  acts: [string[], string[]] | null;
  stats: [Map<string, Stat>, Map<string, Stat>];
  children: Map<string, Node>;
}
const newNode = (): Node => ({ n: 0, acts: null, stats: [new Map(), new Map()], children: new Map() });

/**
 * 今の要求に対して選べる行動（Showdown の選び方の文字列）。待つだけなら ['']。
 * 交代技（ボルトチェンジ・とんぼがえり等。Showdown の selfSwitch を持つ技）は、控えに戦えるポケモンが2匹以上いれば、
 * 交代先ごとに別の手にする：「move 2>switch 3」（技の後の交代で switch 3 を選ぶ）。交代先も含めて勝率を出すため（2026-12-02 利用者の依頼）
 */
export function legalChoices(side: any): string[] {
  const req = side.activeRequest;
  if (!req || req.wait) return [''];
  const out: string[] = [];
  // さいきのいのり：選べるのは倒れたポケモン（復活させる相手）
  if (req.forceSwitch && side.active[0] && side.slotConditions[side.active[0].position]?.revivalblessing) {
    side.pokemon.forEach((p: any, k: number) => { if (p.fainted) out.push(`switch ${k + 1}`); });
    return out.length ? out : ['pass'];
  }
  if (req.forceSwitch) {
    side.pokemon.forEach((p: any, k: number) => { if (k >= 1 && !p.fainted) out.push(`switch ${k + 1}`); });
    return out.length ? out : ['pass'];
  }
  const act = req.active[0];
  const bench: string[] = [];
  side.pokemon.forEach((p: any, k: number) => { if (k >= 1 && !p.fainted) bench.push(`switch ${k + 1}`); });
  act.moves.forEach((m: any, k: number) => {
    if (m.disabled) return;
    const pivot = bench.length >= 2 && !!side.battle?.dex?.moves.get(m.id)?.selfSwitch;
    for (const base of [`move ${k + 1}`, ...(act.canMegaEvo ? [`move ${k + 1} mega`] : [])]) {
      if (pivot) for (const to of bench) out.push(`${base}>${to}`);
      else out.push(base);
    }
  });
  // かげふみ等の交代禁止は要求に出ない（maybeTrapped）ので、ポケモンの本当の状態でも見る（runner.ts の legalActions と同じ）
  if (!act.trapped && !side.active[0]?.trapped) side.pokemon.forEach((p: any, k: number) => { if (k >= 1 && !p.fainted) out.push(`switch ${k + 1}`); });
  return out.length ? out : ['default'];
}

/**
 * 両者の行動を打ち、次のターンの選択か決着まで進める。
 * 交代技の手（「move 2>switch 3」）は、技の後の交代でその交代先を選ぶ（選べなければ rand）。ほかの途中の交代は rand で選ぶ。
 * stopAtFaint：倒れた後の交代（死に出し）は選ばずに止める（探索では、交代先も両者の手として木に入れる）。
 */
export function step(b: any, c0: string, c1: string, rand: () => number, stopAtFaint = false) {
  const plan: (string | null)[] = [null, null];
  const split = (c: string, si: number) => { const k = c.indexOf('>'); if (k < 0) return c; plan[si] = c.slice(k + 1); return c.slice(0, k); };
  c0 = split(c0, 0); c1 = split(c1, 1);
  if (c0) b.choose('p1', c0);
  if (c1) b.choose('p2', c1);
  for (let guard = 0; guard < 6 && !b.ended && b.requestState === 'switch'; guard++) {
    let chose = false;
    for (const [si, side] of b.sides.entries()) {
      const req = side.activeRequest;
      if (!req || req.wait || !req.forceSwitch) continue;
      const fainted = !side.active[0] || side.active[0].fainted;
      if (fainted && stopAtFaint) continue;
      const opts = legalChoices(side);
      const want = !fainted && plan[si] && opts.includes(plan[si]!) ? plan[si]! : null;
      if (want) plan[si] = null;
      b.choose(side.id, want ?? opts[Math.floor(rand() * opts.length)]);
      chose = true;
    }
    if (!chose) break;
  }
}

/** 盤面の良し悪し：p1 が勝つ見込み（0〜1）。残りのポケモンの数とHPの割合、状態異常、能力ランクから。 */
export function evaluate(b: any, boostW = 0.03): number {
  if (b.ended) return b.winner === b.sides[0].name ? 1 : b.winner === b.sides[1].name ? 0 : 0.5;
  const score = (side: any) => {
    let s = 0;
    for (const p of side.pokemon) {
      if (p.fainted || p.hp <= 0) continue;
      s += 0.5 + 0.5 * p.hp / p.maxhp;
      if (p.status && p.status !== 'fnt') s -= p.status === 'slp' || p.status === 'frz' ? 0.15 : 0.08;
      if (p.isActive) for (const k of ['atk', 'spa', 'spe']) s += boostW * Math.max(-3, Math.min(3, p.boosts[k]));
    }
    return s;
  };
  const d = score(b.sides[0]) - score(b.sides[1]);
  return 1 / (1 + Math.exp(-1.6 * d));
}

function select(node: Node, side: 0 | 1, c: number, rand: () => number): string {
  const acts = node.acts![side];
  if (acts.length === 1) return acts[0];
  const stats = node.stats[side];
  const unvisited = acts.filter(a => !stats.get(a)?.n);
  if (unvisited.length) return unvisited[Math.floor(rand() * unvisited.length)];
  const lnN = Math.log(node.n);
  let best = acts[0], bestV = -Infinity;
  for (const a of acts) {
    const st = stats.get(a)!;
    const v = st.w / st.n + c * Math.sqrt(lnN / st.n);
    if (v > bestV) { bestV = v; best = a; }
  }
  return best;
}

/**
 * roots：仮に決めた盤面ごとの Showdown の Battle（p1 がこちら）。clone：速い複製。
 * 戻り値の ours / theirs は、全部の盤面の根元の統計を足したもの（w は p1 から見た勝ちの合計。theirs も p1 から見た値）。
 */
export function search(roots: any[], clone: (b: any) => any, opt: SearchOptions): SearchResult {
  const c = opt.c ?? 0.7, depth = opt.depth ?? 4, rand = opt.rand ?? Math.random, boostW = opt.boost ?? 0.03;
  const trees = roots.map(() => newNode());
  const perRoot = roots.map(() => 0);
  const deadline = performance.now() + opt.timeMs;
  let iters = 0;
  while (iters < (opt.maxIters ?? Infinity)) {
    if ((iters & 7) === 0 && performance.now() > deadline) break;
    const r = iters % roots.length;
    const b = clone(roots[r]);
    let node = trees[r];
    const path: [Node, string, string][] = [];
    let value: number | null = null;
    // 先読みの数えはターンだけ。倒れた後の交代先を選ぶ節（両者の手の木に入れる）は数えない
    for (let d = 0; ;) {
      if (b.ended || d >= depth) { value = evaluate(b, boostW); break; }
      const switchNode = b.requestState === 'switch';
      if (!node.acts) node.acts = [legalChoices(b.sides[0]), legalChoices(b.sides[1])];
      const a0 = select(node, 0, c, rand), a1 = select(node, 1, c, rand);
      // p2 は自分の勝ち（1 - p1 の勝ち）で選ぶので、統計は p1 から見た値のまま持ち、選ぶときに反転する
      path.push([node, a0, a1]);
      step(b, a0, a1, rand, true);
      if (!switchNode) d++;
      const key = a0 + '|' + a1;
      let child = node.children.get(key);
      if (!child) { child = newNode(); node.children.set(key, child); node = child; value = evaluate(b, boostW); break; }
      node = child;
    }
    if (path.length) { const [rt, a0, a1] = path[0]; const k = a0 + '|' + a1; const m = rt.joint ?? (rt.joint = new Map()); const x = m.get(k) ?? { n: 0, w: 0 }; x.n++; x.w += value!; m.set(k, x); }
    for (const [nd, a0, a1] of path) {
      nd.n++;
      const s0 = nd.stats[0].get(a0) ?? { n: 0, w: 0 }; s0.n++; s0.w += value!; nd.stats[0].set(a0, s0);
      const s1 = nd.stats[1].get(a1) ?? { n: 0, w: 0 }; s1.n++; s1.w += 1 - value!; nd.stats[1].set(a1, s1);
    }
    perRoot[r]++;
    iters++;
  }
  const merge = (side: 0 | 1) => {
    const m = new Map<string, Stat>();
    for (const t of trees) for (const [a, st] of t.stats[side]) { const x = m.get(a) ?? { n: 0, w: 0 }; x.n += st.n; x.w += side === 0 ? st.w : st.n - st.w; m.set(a, x); }
    return [...m.entries()].map(([choice, s]) => ({ choice, n: s.n, w: s.w })).sort((x, y) => y.n - x.n);
  };
  const jm = new Map<string, JointStat>();
  for (const t of trees) for (const [k, st] of t.joint ?? []) { const [a0, a1] = k.split('|'); const x = jm.get(k) ?? { a0, a1, n: 0, w: 0 }; x.n += st.n; x.w += st.w; jm.set(k, x); }
  return { iters, perRoot, ours: merge(0), theirs: merge(1), joint: [...jm.values()] };
}

/**
 * 表示の勝率を「相手が読み合いで釣り合う選び方をしたときの勝率」にする。
 * 探索の平均（st.w / st.n）は、相手が広げ方（UCB）で悪い手も試した分を含むので、こちらに甘くなる
 * （2026-12-04 利用者の対戦で、おすすめを選ぶたびに勝率が下がった。相手のいちばん良い手は2割ほどしか試されていなかった）。
 * 根元の「両者の手の組ごとの勝率」の表を作り、読み合いの解（src/select/solve.ts）の相手の確率で、こちらの手ごとの勝率を平均する。
 * 試した回数が少ない組（minN 回未満）は、その行の試した組の平均で埋める。
 */
export function equilibriumStats(ours: ActionStat[], theirs: ActionStat[], joint: JointStat[], solve: (A: number[][]) => { col: number[] }, minN = 3): ActionStat[] {
  const rows = ours.filter(s => s.n > 0).map(s => s.choice), cols = theirs.filter(s => s.n > 0).map(s => s.choice);
  if (rows.length < 1 || cols.length < 2 || !joint.length) return ours;
  const cell = new Map(joint.map(j => [j.a0 + '|' + j.a1, j]));
  const A = rows.map(r => {
    const vals = cols.map(c => { const j = cell.get(r + '|' + c); return j && j.n >= minN ? j.w / j.n : NaN; });
    const seen = vals.filter(v => !Number.isNaN(v)); const avg = seen.length ? seen.reduce((a, b) => a + b, 0) / seen.length : 0.5;
    return vals.map(v => Number.isNaN(v) ? avg : v);
  });
  const y = solve(A).col;
  return ours.map(s => { const i = rows.indexOf(s.choice); if (i < 0) return s; const v = A[i].reduce((a, x, j) => a + x * y[j], 0); return { ...s, w: v * s.n }; });
}

/** 結果を上位3手と勝率・誤差にする。差が誤差（2つの標準誤差を合わせたものの2倍）より小さいときは close を立てる。 */
export function top3(stats: ActionStat[]) {
  const rows = stats.filter(s => s.n > 0).slice(0, 3).map(s => {
    const p = s.w / s.n;
    return { choice: s.choice, n: s.n, winRate: p, se: Math.sqrt(Math.max(p * (1 - p), 0.01) / s.n) };
  });
  return rows.map((r, i) => ({ ...r, closeToNext: i + 1 < rows.length && Math.abs(r.winRate - rows[i + 1].winRate) < 2 * Math.hypot(r.se, rows[i + 1].se) }));
}
