// 相手の1匹の型の候補と、見えた情報での更新（ベイズの式）。画面にも Node にも依存しない。
// 名前はすべて Showdown の英語名で持つ。
export type Stats = Record<'hp' | 'atk' | 'def' | 'spa' | 'spd' | 'spe', number>;
export interface SetCand {
  prior: number;          // 最初の確率（合計1）
  generic: boolean;       // 上位構築にない「それ以外」の型か
  role?: string;
  item: string; ability: string; nature: string; evs: Stats;
  moves: string[];        // 決まっている技（上位構築の型は4つ。generic は空）
  pool?: string[];        // generic の技の候補（ここから4つ）
  poolW?: number[];       // generic の技の候補の選ばれやすさ（pool と同じ並び）。上位構築の型でその技を持つ割合が高いほど大きい
}
export interface PriorEntry {
  name: string; seedCount: number; otherWeight: number;
  seed: { w: number; item: string; ability: string; nature: string; evs: Stats; moves: string[] }[];
  generic: { role: string; pool: string[]; poolW?: number[]; abilities: string[]; items: { item: string; w: number }[]; spreads: { nature: string; evs: Stats; w: number }[] }[];
}

const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** 最初の候補を展開する。上位構築の型に (1-otherWeight)、それ以外の型に otherWeight を配る。 */
export function expandPrior(e: PriorEntry): SetCand[] {
  const out: SetCand[] = [];
  const seedTotal = e.seed.reduce((a, s) => a + s.w, 0);
  const seedMass = e.seed.length ? 1 - e.otherWeight : 0;
  for (const s of e.seed) out.push({ prior: seedMass * s.w / seedTotal, generic: false, item: s.item, ability: s.ability, nature: s.nature, evs: s.evs, moves: s.moves });
  const genMass = 1 - seedMass;
  // generic の技の選ばれやすさ：Smogon の統計の技の採用率があればそれ、なければ 1 ＋ 9 ×（上位構築の型でその技を持つ割合）
  // （前は候補から同じ確率で選んでいたので、わるだくみ等の上位構築にない技が見えると、ほぼ全部の型が持つ技まで低い確率になった）
  const share = (mv: string) => e.seed.length ? e.seed.filter(x => x.moves.some(m => toID(m) === toID(mv))).length / e.seed.length : 0;
  for (const g of e.generic) {
    const roleMass = genMass / e.generic.length;
    const poolW = g.poolW?.length === g.pool.length ? g.poolW.map(w => Math.max(w, 0.01)) : g.pool.map(mv => 1 + 9 * share(mv));
    for (const ab of g.abilities) for (const it of g.items) for (const sp of g.spreads) {
      out.push({ prior: roleMass / g.abilities.length * it.w * sp.w, generic: true, role: g.role, item: it.item, ability: ab, nature: sp.nature, evs: sp.evs, moves: [], pool: g.pool, poolW });
    }
  }
  const total = out.reduce((a, c) => a + c.prior, 0);
  for (const c of out) c.prior /= total;
  return out;
}

function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 1; i <= k; i++) r = r * (n - k + i) / i;
  return r;
}

/** 見えた技の集まり R が出る確率（候補ごと）。上位構築の型：全部持っていれば1。generic：候補から4つ選んで R を全部含む確率。 */
const UNKNOWN_MOVE = 0.05;
export function movesLikelihood(c: SetCand, revealed: string[], lenient = false): number {
  const R = [...new Set(revealed.map(toID))];
  if (!c.generic) { const have = new Set(c.moves.map(toID)); return R.every(m => have.has(m)) ? 1 : 0; }
  // lenient（全部の候補が0になったときだけ）：「それ以外の型」の技の候補（Smogon の採用率の上位）にない技が見えても0にせず、
  // 候補にない技1つごとに UNKNOWN_MOVE を掛け、残りの枠を候補から選ぶ（前は珍しい技を見ると全部消え、型の推定が最初の確率に戻っていた。2026-12-02）。
  // ふだんから0にしないと、上位構築の型の相手で確率が薄まり、当たり具合が下がった（本当の性格と能力ポイント 46.1%→44.5%）ので、ふだんは0のまま
  const pool = new Set((c.pool ?? []).map(toID));
  const known = R.filter(m => pool.has(m)), unknown = R.length - known.length;
  if (R.length > 4) return 0;
  const n = pool.size, k = Math.min(4 - unknown, n);
  if (known.length > k) return 0;
  if (unknown && !lenient) return 0;
  return UNKNOWN_MOVE ** unknown * choose(n - known.length, k - known.length) / choose(n, k);
}

/** 見えた情報。like は候補ごとの「その情報が見える確率」（0〜1）。 */
export interface Clue { label: string; like: (c: SetCand) => number }

export const clueItem = (item: string): Clue => ({ label: `持ち物が ${item}`, like: c => toID(c.item) === toID(item) ? 1 : 0 });
export const clueNotItem = (item: string): Clue => ({ label: `持ち物が ${item} ではない`, like: c => toID(c.item) === toID(item) ? 0 : 1 });
export const clueAbility = (ability: string): Clue => ({ label: `特性が ${ability}`, like: c => toID(c.ability) === toID(ability) ? 1 : 0 });

/** 1匹の推定。見えた技と、それ以外の手がかりを持ち、確率を出す。 */
export class OpponentSet {
  cands: SetCand[];
  moves: string[] = [];
  clues: Clue[] = [];
  private cache: number[] | null = null;
  private baseCache: number[] | null = null;
  /** パーティ単位の持ち物の重み（持ち物の ID → 掛ける値）。同じ持ち物は1チーム1つまでなので、仲間が持っていそうな持ち物ほど小さい（2026-12-02） */
  private itemFactor: Map<string, number> | null = null;
  constructor(cands: SetCand[]) { this.cands = cands; }
  revealMove(m: string) { if (!this.moves.some(x => toID(x) === toID(m))) { this.moves.push(m); this.cache = null; this.baseCache = null; } }
  add(clue: Clue) { this.clues.push(clue); this.cache = null; this.baseCache = null; }
  setItemFactor(f: Map<string, number> | null) { this.itemFactor = f; this.cache = null; }
  /** 候補ごとの今の確率（合計1）。パーティ単位の持ち物の重みも入れる。どの候補とも合わないときは null。 */
  posterior(): number[] | null {
    if (this.cache) return this.cache;
    const base = this.posteriorBase(); if (!base) return null;
    const f = this.itemFactor;
    if (!f || !f.size) { this.cache = base; return base; }
    const w = base.map((p, k) => p * (f.get(toID(this.cands[k].item)) ?? 1));
    const total = w.reduce((a, b) => a + b, 0);
    // 仲間の見込みで全部の候補が0になるときは（見込みが食い違う）、パーティ単位の重みを使わない
    this.cache = total > 0 ? w.map(x => x / total) : base;
    return this.cache;
  }
  /** パーティ単位の持ち物の重みを入れない確率（仲間の重みを作るときに使う） */
  posteriorBase(): number[] | null {
    if (this.baseCache) return this.baseCache;
    const weigh = (lenient: boolean) => this.cands.map(c => {
      let p = c.prior * movesLikelihood(c, this.moves, lenient);
      for (const cl of this.clues) { if (!p) break; p *= cl.like(c); }
      return p;
    });
    let w = weigh(false);
    let total = w.reduce((a, b) => a + b, 0);
    // 全部の候補が0になったときだけ、候補にない技を少しの確率で認めて計算し直す
    if (!(total > 0)) { w = weigh(true); total = w.reduce((a, b) => a + b, 0); }
    if (!(total > 0)) return null;
    this.baseCache = w.map(x => x / total);
    return this.baseCache;
  }
  /** 持ち物ごとの確率（パーティ単位の重みを入れない）。仲間の重みを作るため */
  itemMarginalBase(): Map<string, number> {
    const post = this.posteriorBase(); const m = new Map<string, number>();
    if (!post) return m;
    this.cands.forEach((c, i) => { if (post[i]) { const k = toID(c.item); m.set(k, (m.get(k) ?? 0) + post[i]); } });
    return m;
  }
  /** 項目ごとの確率（持ち物、特性、性格など）。key で値を取り出す。 */
  marginal(key: (c: SetCand) => string): Map<string, number> {
    const post = this.posterior(); const m = new Map<string, number>();
    if (!post) return m;
    this.cands.forEach((c, i) => { if (post[i]) { const k = key(c); m.set(k, (m.get(k) ?? 0) + post[i]); } });
    return new Map([...m.entries()].sort((a, b) => b[1] - a[1]));
  }
  /** まだ見えていない技を含め、各技を持っている確率。 */
  moveProbabilities(): Map<string, number> {
    const post = this.posterior(); const m = new Map<string, number>();
    if (!post) return m;
    const R = new Set(this.moves.map(toID));
    this.cands.forEach((c, i) => {
      const p = post[i]; if (!p) return;
      if (!c.generic) { for (const mv of c.moves) m.set(mv, (m.get(mv) ?? 0) + p); return; }
      // generic：見えた技は確定。残りの枠は、候補の残りから選ばれやすさに応じて選ぶ（重みつきで slots 回、戻さずに選ぶときの入る確率の近似）
      const pool = c.pool ?? []; const restIdx = pool.map((x, k) => k).filter(k => !R.has(toID(pool[k])));
      const slots = Math.max(0, Math.min(4, pool.length) - R.size);
      const wOf = (k: number) => c.poolW?.[k] ?? 1;
      const W = restIdx.reduce((a, k) => a + wOf(k), 0);
      pool.forEach((mv, k) => {
        const inc = R.has(toID(mv)) ? 1 : !W ? 0 : slots >= restIdx.length ? 1 : 1 - Math.pow(1 - wOf(k) / W, slots);
        m.set(mv, (m.get(mv) ?? 0) + p * inc);
      });
    });
    return new Map([...m.entries()].sort((a, b) => b[1] - a[1]));
  }
  /** 探索で使うために、今の確率に従って型を1つ抜き出す（generic は残りの技も抜き出して4つにする）。 */
  sample(rand: () => number): { item: string; ability: string; nature: string; evs: Stats; moves: string[] } | null {
    const post = this.posterior(); if (!post) return null;
    let r = rand(), i = 0;
    for (; i < post.length - 1; i++) { r -= post[i]; if (r <= 0) break; }
    const c = this.cands[i];
    let moves = c.moves;
    if (c.generic) {
      const R = new Set(this.moves.map(toID));
      const pool = c.pool ?? [];
      const rest = pool.map((x, k) => ({ x, w: c.poolW?.[k] ?? 1 })).filter(o => !R.has(toID(o.x)));
      const pick = [...this.moves];
      // 残りの技は、選ばれやすさに応じて戻さずに選ぶ
      while (pick.length < 4 && rest.length) {
        let r = rand() * rest.reduce((a, o) => a + o.w, 0), j = 0;
        for (; j < rest.length - 1; j++) { r -= rest[j].w; if (r <= 0) break; }
        pick.push(rest.splice(j, 1)[0].x);
      }
      moves = pick;
    }
    return { item: c.item, ability: c.ability, nature: c.nature, evs: c.evs, moves };
  }
}
