// 強い構築を探す仕組み（docs/plan.md の MT-1）：3匹（先発つき）どうしの勝ちやすさの式。
// p1 の3匹 A（A[0] が先発）が p2 の3匹 B に勝つ確率を
//   σ( bias + Σ_{a∈A} s_a − Σ_{b∈B} s_b + l_{A[0]} − l_{B[0]} + Σ_{a∈A, b∈B} (u_a·v_b − u_b·v_a) )
// とする。s：型の強さ、l：先発の強さ、u・v：型どうしの相性（d 個の数。u_a·v_b − u_b·v_a は a と b を入れ替えると符号が反転する）、
// bias：p1 側の有利（試合を作るときの左右の差。予測では 0 にして使う）。
// 学ぶ：試合の勝ち負け（決着なしは0.5）への対数の外れを、L2 で0に寄せながら、1試合ずつ小さくする。
export interface MetaModel { d: number; n: number; bias: number; s: number[]; l: number[]; u: number[][]; v: number[][] }
export interface Game { a: number[]; b: number[]; y: number }
export interface FitOpts { d?: number; epochs?: number; lr?: number; l2?: number; l2uv?: number; seed?: number; lead?: boolean }

const sig = (z: number) => 1 / (1 + Math.exp(-z));

export function logit(m: MetaModel, a: number[], b: number[], withBias = false): number {
  let z = withBias ? m.bias : 0;
  for (const i of a) z += m.s[i];
  for (const j of b) z -= m.s[j];
  z += m.l[a[0]] - m.l[b[0]];
  if (m.d) for (const i of a) for (const j of b) { const ui = m.u[i], vi = m.v[i], uj = m.u[j], vj = m.v[j]; for (let k = 0; k < m.d; k++) z += ui[k] * vj[k] - uj[k] * vi[k]; }
  return z;
}
/** A が B に勝つ確率（左右の差は入れない） */
export const winProb = (m: MetaModel, a: number[], b: number[]) => sig(logit(m, a, b));

export function parseGames(text: string): Game[] {
  const out: Game[] = [];
  for (const line of text.split('\n')) {
    const p = line.split('|'); if (p.length !== 3) continue;
    const a = p[0].split(',').map(Number), b = p[1].split(',').map(Number), y = Number(p[2]);
    if (a.length === 3 && b.length === 3 && Number.isFinite(y)) out.push({ a, b, y });
  }
  return out;
}

export function fitMeta(games: Game[], n: number, o: FitOpts = {}): MetaModel {
  // 1試合ずつ足していく学び方（確率的勾配降下）。2026-12-05：Adam（256試合ずつの平均、最初の値±0.01）では、作り物の試合で相性を学べなかった
  // （相性の数が0.02前後から育たず、強さだけの式より外れた）。最初の値を±0.1、1試合ずつにすると学べた（.build/synth2.ts）。
  const d = o.d ?? 8, epochs = o.epochs ?? 15, lr = o.lr ?? 0.02, l2 = o.l2 ?? 1e-4, l2uv = o.l2uv ?? 1e-4, useLead = o.lead !== false;
  let st = (o.seed ?? 1) >>> 0 || 1; const rand = () => { st = (st * 1664525 + 1013904223) >>> 0; return st / 4294967296; };
  const m: MetaModel = { d, n, bias: 0, s: new Array(n).fill(0), l: new Array(n).fill(0), u: [], v: [] };
  for (let i = 0; i < n; i++) { m.u.push(Array.from({ length: d }, () => (rand() - 0.5) * 0.2)); m.v.push(Array.from({ length: d }, () => (rand() - 0.5) * 0.2)); }
  const idx = games.map((_, i) => i);
  for (let ep = 0; ep < epochs; ep++) {
    // 後半は少しずつ歩幅を小さくする
    const eta = lr / (1 + Math.max(0, ep - epochs / 2) / 2);
    for (let i = idx.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
    for (const gi of idx) {
      const g = games[gi];
      const e = sig(logit(m, g.a, g.b, true)) - g.y; // 対数の外れの、ロジットでの傾き
      m.bias -= eta * 0.1 * e;
      for (const i of g.a) m.s[i] -= eta * (e + l2 * m.s[i]);
      for (const j of g.b) m.s[j] -= eta * (-e + l2 * m.s[j]);
      if (useLead) { m.l[g.a[0]] -= eta * (e + l2 * m.l[g.a[0]]); m.l[g.b[0]] -= eta * (-e + l2 * m.l[g.b[0]]); }
      if (d) for (const i of g.a) for (const j of g.b) {
        const ui = m.u[i], vi = m.v[i], uj = m.u[j], vj = m.v[j];
        for (let k = 0; k < d; k++) {
          // ∂z/∂u_i = v_j、∂z/∂v_j = u_i、∂z/∂u_j = −v_i、∂z/∂v_i = −u_j
          const a1 = ui[k], b1 = vj[k], a2 = uj[k], b2 = vi[k];
          ui[k] -= eta * (e * b1 + l2uv * a1); vj[k] -= eta * (e * a1 + l2uv * b1);
          uj[k] -= eta * (-e * b2 + l2uv * a2); vi[k] -= eta * (-e * a2 + l2uv * b2);
        }
      }
    }
  }
  return m;
}

/** 外れの大きさ（試合ごと）：ブライアー（(p−y)²）。左右の差も入れて当てる */
export const brierOf = (m: MetaModel, g: Game) => (sig(logit(m, g.a, g.b, true)) - g.y) ** 2;
