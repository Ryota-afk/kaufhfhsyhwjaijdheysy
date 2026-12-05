// 相手の選出を「人の選び方」で予測する（docs/plan.md の OS-2）。
// 考え方：人は構築ごとのいつもの3匹を軸に、こちらの6匹を見て一部を入れ替える。そこで、相手の各ポケモン i の「選ばれやすさ」s_i を
//   s_i = α[種族] ＋ Σ_{こちらの o} w[種族|o] ＋ γ_rule×Σ_o R[種族|o] ＋ γ_off×（i の型の攻めの通り、平均） ＋ γ_def×（o の型から i への通り、平均）
// とし、3匹の組 t の確率を exp(Σ_{i∈t} s_i ＋ メガの数の項) に比例させる（足し算の式。学ぶ材料と同じ形で、上位構築にない相手にも種族で使える）。
//   α：記事の選出で、その種族が選出に入りやすいか
//   w：記事の条件つき選出（どの相手にどの3匹）から学ぶ、種族どうしの出しやすさ
//   R：記事の1匹ごとの出し分け（この相手がいれば出す＝＋1、出さない＝−1）を種族どうしで数えたもの
//   メガの数：3匹のうちメガストーン持ちが0・1・2匹のときの重み（1匹を0として学ぶ）。相手の持ち物が分からないときは、各ポケモンの
//     メガストーン持ちの確率から、メガの数の確率を出して混ぜる
// 先発：選出の3匹のうち、種族ごとの「先発になりやすさ」（記事の先発を数え、3分の1に寄せる）に比例させる。
// 係数はすべて記事のデータ（と対戦記録）から、正解の組の確率が高くなるように学ぶ（L2 で0に寄せる）。

export type Key = string;
export const TRIOS: number[][] = (() => { const t: number[][] = []; for (let a = 0; a < 6; a++) for (let b = a + 1; b < 6; b++) for (let c = b + 1; c < 6; c++) t.push([a, b, c]); return t; })();
const tkey = (t: number[]) => [...t].sort((a, b) => a - b).join(',');

export interface HumanCtx {
  /** 種族の見出し（形違いをまとめる。例：rotomwash → rotom） */
  base(id: string): string;
  /** 種族のタイプ */
  types(id: string): string[];
  /** 攻めのタイプから守りのタイプへの倍率の2の対数（効果なしは −2 として扱う） */
  eff(atk: string, def: string[]): number;
}

/** 学ぶ材料1件：相手の6匹、各ポケモンのメガストーン持ちの確率、こちらの見えている種族、実際の選出として合う3匹の組 */
export interface HumanRow { team: string[]; mega: number[]; opp: string[]; ok: Key[]; lead?: number | null; w?: number }

export interface HumanModel {
  alpha: Record<string, number>;
  pair: Record<string, number>;          // `${種族}|${こちらの種族}`
  rule: Record<string, number>;          // 記事の1匹ごとの出し分けの数（種族どうし）
  g: { rule: number; off: number; def: number };
  mu: [number, number, number];          // メガの数 0・1・2（以上）の重み。1 は 0 に固定
  lead: Record<string, number>;          // 先発になりやすさ（対数）
  pairUse: boolean;
}

export interface HumanOpts { l2a?: number; l2p?: number; l2g?: number; iters?: number; lr?: number; pair?: boolean; matchup?: boolean; rule?: boolean }

function offScore(ctx: HumanCtx, a: string, d: string) {
  const td = ctx.types(d); let best = -2;
  for (const t of ctx.types(a)) best = Math.max(best, ctx.eff(t, td));
  return best;
}

/** メガストーン持ちが 0・1・2匹以上になる確率（各ポケモンが独立に持つとして） */
function megaCount(p: number[]): [number, number, number] {
  let d = [1, 0, 0];
  for (const x of p) d = [d[0] * (1 - x), d[1] * (1 - x) + d[0] * x, d[2] + d[1] * x];
  return [d[0], d[1], d[2]];
}

interface Feat { sp: string[]; pairKeys: string[][]; rule: number[]; off: number[]; def: number[]; mc: [number, number, number][] }
function features(ctx: HumanCtx, rule: Record<string, number>, team: string[], mega: number[], opp: string[]): Feat {
  const sp = team.map(s => ctx.base(s)), op = opp.map(s => ctx.base(s));
  const pairKeys = sp.map(s => op.map(o => `${s}|${o}`));
  const r = sp.map(s => op.reduce((a, o) => a + (rule[`${s}|${o}`] ?? 0), 0));
  const off = team.map(s => opp.length ? opp.reduce((a, o) => a + offScore(ctx, s, o), 0) / opp.length : 0);
  const def = team.map(s => opp.length ? opp.reduce((a, o) => a + offScore(ctx, o, s), 0) / opp.length : 0);
  const mc = TRIOS.map(t => megaCount(t.map(i => mega[i] ?? 0)));
  return { sp, pairKeys, rule: r, off, def, mc };
}

function monScores(m: HumanModel, f: Feat) {
  return f.sp.map((s, i) => (m.alpha[s] ?? 0) + (m.pairUse ? f.pairKeys[i].reduce((a, k) => a + (m.pair[k] ?? 0), 0) : 0)
    + m.g.rule * f.rule[i] + m.g.off * f.off[i] + m.g.def * f.def[i]);
}
function trioLogits(m: HumanModel, f: Feat, s: number[]) {
  return TRIOS.map((t, j) => {
    const mc = f.mc[j], M = mc[0] * Math.exp(m.mu[0]) + mc[1] + mc[2] * Math.exp(m.mu[2]);
    return s[t[0]] + s[t[1]] + s[t[2]] + Math.log(Math.max(M, 1e-12));
  });
}
const softmax = (z: number[]) => { const mx = Math.max(...z); const e = z.map(x => Math.exp(x - mx)); const s = e.reduce((a, b) => a + b, 0); return e.map(x => x / s); };

/** 記事の1匹ごとの出し分けを、種族どうしの数にする（出す＋1、出さない−1、その種族が載った構築の数＋1 で割る） */
export function ruleTable(ctx: HumanCtx, items: { species: string; bring: string[]; avoid: string[] }[]): Record<string, number> {
  const sum: Record<string, number> = {}, n: Record<string, number> = {};
  for (const it of items) {
    const s = ctx.base(it.species); n[s] = (n[s] ?? 0) + 1;
    for (const o of it.bring) sum[`${s}|${ctx.base(o)}`] = (sum[`${s}|${ctx.base(o)}`] ?? 0) + 1;
    for (const o of it.avoid) sum[`${s}|${ctx.base(o)}`] = (sum[`${s}|${ctx.base(o)}`] ?? 0) - 1;
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(sum)) out[k] = v / ((n[k.split('|')[0]] ?? 0) + 1);
  return out;
}

export function fitHuman(ctx: HumanCtx, rows: HumanRow[], rule: Record<string, number>, o: HumanOpts = {}): HumanModel {
  const l2a = o.l2a ?? 0.3, l2p = o.l2p ?? 1, l2g = o.l2g ?? 0.1, iters = o.iters ?? 300, lr = o.lr ?? 0.05;
  const useRule = o.rule !== false, useMatch = o.matchup !== false, usePair = o.pair !== false;
  const m: HumanModel = { alpha: {}, pair: {}, rule: useRule ? rule : {}, g: { rule: 0, off: 0, def: 0 }, mu: [0, 0, 0], lead: {}, pairUse: usePair };
  const F = rows.map(r => features(ctx, m.rule, r.team, r.mega, r.opp));
  const okIdx = rows.map(r => { const set = new Set(r.ok); return TRIOS.map(t => set.has(tkey(t))); });
  // Adam
  const st = new Map<string, { m: number; v: number }>();
  let step = 0;
  const upd = (name: string, get: () => number, set: (x: number) => void, g: number) => {
    let s = st.get(name); if (!s) { s = { m: 0, v: 0 }; st.set(name, s); }
    s.m = 0.9 * s.m + 0.1 * g; s.v = 0.999 * s.v + 0.001 * g * g;
    const mh = s.m / (1 - 0.9 ** step), vh = s.v / (1 - 0.999 ** step);
    set(get() - lr * mh / (Math.sqrt(vh) + 1e-8));
  };
  const W = rows.reduce((a, r) => a + (r.w ?? 1), 0);
  for (let it = 0; it < iters; it++) {
    step++;
    const ga: Record<string, number> = {}, gp: Record<string, number> = {};
    let gr = 0, go = 0, gd = 0, g0 = 0, g2 = 0;
    rows.forEach((r, ri) => {
      const f = F[ri], w = (r.w ?? 1) / W;
      const s = monScores(m, f), z = trioLogits(m, f, s), P = softmax(z);
      const zc = z.map((x, j) => okIdx[ri][j] ? x : -Infinity);
      if (!okIdx[ri].some(Boolean)) return;
      const Pc = softmax(zc);
      const gs = [0, 0, 0, 0, 0, 0];
      TRIOS.forEach((t, j) => {
        const d = (P[j] - Pc[j]) * w; if (!d) return;
        for (const i of t) gs[i] += d;
        const mc = f.mc[j], M = mc[0] * Math.exp(m.mu[0]) + mc[1] + mc[2] * Math.exp(m.mu[2]);
        g0 += d * mc[0] * Math.exp(m.mu[0]) / M; g2 += d * mc[2] * Math.exp(m.mu[2]) / M;
      });
      f.sp.forEach((sp, i) => {
        ga[sp] = (ga[sp] ?? 0) + gs[i];
        if (usePair) for (const k of f.pairKeys[i]) gp[k] = (gp[k] ?? 0) + gs[i];
        gr += gs[i] * f.rule[i]; go += gs[i] * f.off[i]; gd += gs[i] * f.def[i];
      });
    });
    const sc = 1 / W; // L2 は材料1件あたりの強さ
    for (const [k, g] of Object.entries(ga)) upd('a' + k, () => m.alpha[k] ?? 0, x => { m.alpha[k] = x; }, g + l2a * sc * (m.alpha[k] ?? 0));
    for (const [k, g] of Object.entries(gp)) upd('p' + k, () => m.pair[k] ?? 0, x => { m.pair[k] = x; }, g + l2p * sc * (m.pair[k] ?? 0));
    if (useRule) upd('gr', () => m.g.rule, x => { m.g.rule = x; }, gr + l2g * sc * m.g.rule);
    if (useMatch) { upd('go', () => m.g.off, x => { m.g.off = x; }, go + l2g * sc * m.g.off); upd('gd', () => m.g.def, x => { m.g.def = x; }, gd + l2g * sc * m.g.def); }
    upd('m0', () => m.mu[0], x => { m.mu[0] = x; }, g0 + l2g * sc * m.mu[0]);
    upd('m2', () => m.mu[2], x => { m.mu[2] = x; }, g2 + l2g * sc * m.mu[2]);
  }
  // 先発：種族ごとに「先発だった回数＋1」／「先発が分かる選出に入った回数＋3」の対数（3分の1に寄せる）
  const lc: Record<string, [number, number]> = {};
  for (const r of rows) {
    if (r.lead === null || r.lead === undefined || r.ok.length !== 1) continue;
    for (const i of r.ok[0].split(',').map(Number)) { const s = ctx.base(r.team[i]); const c = lc[s] ?? [0, 0]; c[1]++; if (i === r.lead) c[0]++; lc[s] = c; }
  }
  for (const [s, [a, b]] of Object.entries(lc)) m.lead[s] = Math.log((a + 1) / (b + 3)) - Math.log(1 / 3);
  return m;
}

/** 相手の6匹（種族）、各ポケモンのメガストーン持ちの確率、こちらの6匹（種族）から、3匹の組と先発の確率 */
export function predictHuman(ctx: HumanCtx, m: HumanModel, team: string[], mega: number[], opp: string[]): { trio: Map<Key, number>; lead: number[]; mon: number[] } {
  const f = features(ctx, m.rule, team, mega, opp);
  const P = softmax(trioLogits(m, f, monScores(m, f)));
  const trio = new Map<Key, number>(), lead = [0, 0, 0, 0, 0, 0], mon = [0, 0, 0, 0, 0, 0];
  const ls = f.sp.map(s => Math.exp(m.lead[s] ?? 0));
  TRIOS.forEach((t, j) => {
    trio.set(tkey(t), P[j]);
    const z = t.reduce((a, i) => a + ls[i], 0);
    for (const i of t) { lead[i] += P[j] * ls[i] / z; mon[i] += P[j]; }
  });
  return { trio, lead, mon };
}
