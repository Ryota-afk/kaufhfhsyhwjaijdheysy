// 選出の表（data/precomputed/<パーティ>/env-*.json）を読んで、相性の式の材料にする（src/meta/table-games.ts、docs/plan.md の EV-3）。
// 相手の型の番号：表に team.ids があればそれ（2026-12-22 から）。それより前の表は data/env/table-ids.json（git の履歴から1回だけ作った対応表）。
// 画像から読んだ型をそのまま使った表（team.keys、EV-9b）は、相手の型も一覧の外の型として足す。
// こちらの型：表の mons（1匹ずつの目印）、なければ今のパーティ、それも違えば table-ids.json の parties。
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { partyKey } from '../../src/select/key.ts';
import { monKeys, alignOrder } from '../../src/select/remap.ts';
import { ExtraSets, tableGames } from '../../src/meta/table-games.ts';
import type { Game } from '../../src/meta/model.ts';

const json = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
export function loadTableGames(pool: { species: string }[], root = 'data/precomputed'): { games: Game[]; extra: ExtraSets; tables: number; skipped: number } {
  const extra = new ExtraSets(pool.length), games: Game[] = [];
  let tables = 0, skipped = 0;
  const old = existsSync('data/env/table-ids.json') ? json('data/env/table-ids.json') : { teams: {}, parties: {} };
  if (!existsSync(root)) return { games, extra, tables, skipped };
  for (const party of readdirSync(root).filter(p => statSync(`${root}/${p}`).isDirectory()).sort()) {
    const pf = `data/parties/${party}.json`, mons = existsSync(pf) ? json(pf).mons : null;
    const curKey = mons ? partyKey(mons) : null;
    for (const f of readdirSync(`${root}/${party}`).filter(f => /^env-\d+\.json$/.test(f)).sort()) {
      const s = json(`${root}/${party}/${f}`);
      if (!(s.games > 0)) continue;
      const keys: string[] | undefined = s.mons ?? (s.partyKey === curKey ? monKeys(mons) : old.parties[s.partyKey]);
      const ids: number[] | undefined = s.team.ids ?? old.teams[s.team.rank];
      // 型の番号の並びを、表の列の並びにそろえる
      if (keys && s.team.keys) { tables++; for (const g of tableGames(s, keys.map(k => extra.id(k)), s.team.keys.map((k: string) => extra.id(k)))) games.push(g); continue; }
      const order = ids && ids.every(i => i < pool.length) ? alignOrder(ids.map(i => pool[i].species), s.team.species) : null;
      if (!keys || !order) { skipped++; continue; }
      const theirs = order.map(i => ids![i]);
      tables++;
      for (const g of tableGames(s, keys.map(k => extra.id(k)), theirs)) games.push(g);
    }
  }
  return { games, extra, tables, skipped };
}
