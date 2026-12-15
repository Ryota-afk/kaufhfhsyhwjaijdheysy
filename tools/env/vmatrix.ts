// 構築どうしの勝率の表 V（docs/plan.md EV-3）：V[i][j] は構築 i が j に、選出を読み合ったときの勝率（相性の式 data/meta/model.json で見積もる）。
// 値(i,j)+値(j,i)=1 なので、上の三角だけ計算する。並べて計算し（worker_threads）、作業用の置き場（.cache/env/）に置いて使い回す。
// 置き場のファイル名は、構築の集まりと式の中身から作る（どちらかが変われば作り直す）。
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { pairValue } from '../../src/meta/search.ts';

export async function computeV(teams: number[][], opt: { threads?: number; log?: boolean } = {}): Promise<Float32Array> {
  const n = teams.length;
  const model = readFileSync('data/meta/model.json', 'utf8'), pool = readFileSync('data/meta/pool.json', 'utf8');
  const hash = createHash('sha1').update(model).update(pool).update(JSON.stringify(teams)).digest('hex').slice(0, 16);
  const file = `.cache/env/V-${hash}.bin`;
  if (existsSync(file)) {
    const buf = readFileSync(file);
    return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4).slice();
  }
  const threads = opt.threads ?? availableParallelism();
  const V = new Float32Array(n * n);
  const t0 = Date.now();
  // 行を交互に分ける（上の三角は前の行ほど長いので、交互にすると分担の量がそろう）
  await Promise.all(Array.from({ length: threads }, (_, k) => new Promise<void>((res, rej) => {
    const w = new Worker(new URL(import.meta.url), { execArgv: ['--import', 'tsx'], workerData: { teams, k, threads } });
    w.on('message', (m: { i: number; vals: number[] }) => {
      for (let jj = 0; jj < m.vals.length; jj++) { const j = m.i + 1 + jj; V[m.i * n + j] = m.vals[jj]; V[j * n + m.i] = 1 - m.vals[jj]; }
      if (opt.log && m.i % 200 === 0) console.log(`勝率の表：${m.i}/${n}行 ${((Date.now() - t0) / 1000).toFixed(0)}秒`);
    });
    w.on('error', rej);
    w.on('exit', () => res());
  })));
  for (let i = 0; i < n; i++) V[i * n + i] = 0.5;
  mkdirSync('.cache/env', { recursive: true });
  writeFileSync(file, Buffer.from(V.buffer));
  if (opt.log) console.log(`勝率の表 ${n}×${n}：${((Date.now() - t0) / 1000).toFixed(0)}秒（${threads}並べ）`);
  return V;
}

if (!isMainThread && workerData?.teams) {
  const { teams, k, threads } = workerData as { teams: number[][]; k: number; threads: number };
  const model = JSON.parse(readFileSync('data/meta/model.json', 'utf8'));
  const pool = JSON.parse(readFileSync('data/meta/pool.json', 'utf8')).sets;
  for (let i = k; i < teams.length; i += threads) {
    const vals: number[] = [];
    for (let j = i + 1; j < teams.length; j++) vals.push(pairValue(model, pool, teams[i], teams[j]).value);
    parentPort!.postMessage({ i, vals });
  }
}
