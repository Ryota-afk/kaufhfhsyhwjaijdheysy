// ブラウザで探索を並べて動かす。仮に決めた盤面を Worker に配り、時間で打ち切って、根元の統計を足し合わせる。
import type { Position } from '../engine/position.ts';
import { top3, equilibriumStats, type ActionStat, type JointStat } from './mcts.ts';
import { solveMatrix } from '../select/solve.ts';

export class SearchPool {
  private workers: Worker[] = [];
  private ready: Promise<void>[] = [];
  constructor(n: number, make: () => Worker) {
    for (let i = 0; i < n; i++) {
      const w = make();
      this.workers.push(w);
      this.ready.push(new Promise((res, rej) => {
        w.onmessage = ev => { if (ev.data.type === 'ready') res(); else if (ev.data.type === 'error') rej(new Error(ev.data.message)); };
        w.onerror = e => rej(new Error(e.message));
      }));
    }
  }
  get size() { return this.workers.length; }
  // 頼みごとの番号。前の計算が終わる前に新しい計算を頼むと、前の計算の答えは捨てる（新しい計算の答えと取り違えない）
  private reqId = 0;
  async run(positions: Position[], timeMs: number, opt: { c?: number; depth?: number; seed?: number; boost?: number; mode?: 'rollout'; eps?: number } = {}) {
    await Promise.all(this.ready);
    const id = ++this.reqId;
    const n = Math.min(this.workers.length, positions.length);
    const parts: Position[][] = Array.from({ length: n }, () => []);
    positions.forEach((p, i) => parts[i % n].push(p));
    const t0 = performance.now();
    const results = await Promise.all(parts.map((ps, i) => new Promise<any>((res, rej) => {
      const w = this.workers[i];
      w.onmessage = ev => { if (ev.data.id !== id) return; if (ev.data.type === 'error') rej(new Error(ev.data.message)); else res(ev.data); };
      w.postMessage({ type: 'search', id, positions: ps, timeMs, c: opt.c ?? 0.7, depth: opt.depth ?? 4, boost: opt.boost, mode: opt.mode, eps: opt.eps, seed: (opt.seed ?? Date.now()) + i * 7919 });
    })));
    const merge = (key: 'ours' | 'theirs') => {
      const m = new Map<string, ActionStat>();
      for (const r of results) for (const s of r[key] as ActionStat[]) { const x = m.get(s.choice) ?? { choice: s.choice, n: 0, w: 0 }; x.n += s.n; x.w += s.w; m.set(s.choice, x); }
      return [...m.values()].sort((a, b) => b.n - a.n);
    };
    const raw = merge('ours'), theirs = merge('theirs');
    const jm = new Map<string, JointStat>();
    for (const r of results) for (const j of (r.joint ?? []) as JointStat[]) { const k = j.a0 + '|' + j.a1; const x = jm.get(k) ?? { a0: j.a0, a1: j.a1, n: 0, w: 0 }; x.n += j.n; x.w += j.w; jm.set(k, x); }
    // 表示の勝率は、相手が読み合いで釣り合う選び方をしたときの勝率（手の並びは探索の回数のまま）。解けなければ探索の平均のまま
    let ours = raw;
    try { ours = equilibriumStats(raw, theirs, [...jm.values()], solveMatrix); } catch { /* 探索の平均のまま */ }
    return { iters: results.reduce((a, r) => a + r.iters, 0), ms: performance.now() - t0, ours, raw, theirs, top: top3(ours), stale: id !== this.reqId };
  }
  terminate() { this.workers.forEach(w => w.terminate()); }
}
