// イリュージョン（ゾロアーク・ヒスイゾロアーク）：ほかのポケモンに化けて出てくる。化けていたと分かったら、
// そのポケモンが場に出たときから今までの記録の「相手のポケモン（6匹の番号）」を、ゾロアークの番号に書き換える。
// 書き換えた記録で記録係を最初から当て直すと、化けている間に出た技・持ち物・ダメージの手がかりはゾロアークのものになる。
import type { StartInput, TurnInput, ReplaceInput } from './analyze.ts';

export interface BattleSteps { start: StartInput; turns: { input?: TurnInput; replace?: ReplaceInput; [k: string]: any }[] }

/** 各手順の後の相手の場のポケモン（6匹の番号）。[始め, 1つ目の手順の後, …] */
export function oppActiveTrail(doc: BattleSteps): number[] {
  const out = [doc.start.oppLead];
  let cur = doc.start.oppLead;
  for (const st of doc.turns) {
    if (st.replace) { if (st.replace.oppTo !== undefined) cur = st.replace.oppTo; }
    else if (st.input) cur = st.input.after.oppActive;
    out.push(cur);
  }
  return out;
}

/**
 * 今の相手の場のポケモン disguised は、本当はゾロアーク（6匹の番号 zoroark）だった。今の場に出たとき（disguised が場に出た最後の手順）から
 * 最後の手順までの、disguised の番号を zoroark に書き換える（doc を書き換えて返す）。書き換えた手順の数も返す。
 */
export function remapIllusion(doc: BattleSteps, disguised: number, zoroark: number): number {
  const trail = oppActiveTrail(doc);
  if (trail[trail.length - 1] !== disguised) throw new Error('今の相手の場のポケモンが、化けていたポケモンではありません');
  // 今の場に出た手順：後ろから見て、場のポケモンが disguised でなかった最後の位置の次。
  // ただし、disguised が場にいる間に disguised への交代（化けた姿で出てきた。画面では同じポケモンが出直したように見える）があれば、そこまで
  const broughtIn = (st: BattleSteps['turns'][number]) => st.replace ? st.replace.oppTo === disguised :
    !!st.input && ((st.input.opp.kind === 'switch' && st.input.opp.to === disguised) || st.input.oppPivotTo === disguised);
  let k = trail.length - 1;
  while (k > 0 && trail[k - 1] === disguised && !broughtIn(doc.turns[k - 1])) k--;
  const sw = (i: number | undefined) => i === disguised ? zoroark : i;
  if (k === 0) doc.start.oppLead = zoroark;
  let changed = 0;
  // trail[k] は doc.turns[k - 1] の後の値。場に出た手順（k - 1、k = 0 なら始め）から書き換える
  for (let j = Math.max(0, k - 1); j < doc.turns.length; j++) {
    const st = doc.turns[j];
    if (st.replace) { if (st.replace.oppTo === disguised) { st.replace.oppTo = zoroark; changed++; } continue; }
    const t = st.input; if (!t) continue;
    if (t.opp.kind === 'switch' && t.opp.to === disguised) t.opp = { ...t.opp, to: zoroark };
    if (t.after.oppActive === disguised) t.after = { ...t.after, oppActive: zoroark };
    if (t.after.oppHps && disguised in t.after.oppHps) { const h = { ...t.after.oppHps }; h[zoroark] = h[disguised]; delete h[disguised]; t.after = { ...t.after, oppHps: h }; }
    if (t.oppPivotTo === disguised) t.oppPivotTo = zoroark;
    if (t.oppRevived === disguised) t.oppRevived = zoroark;
    if (t.oppItems && disguised in t.oppItems) { const it = { ...t.oppItems }; it[zoroark] = it[disguised]; delete it[disguised]; t.oppItems = it; }
    changed++;
  }
  return changed;
}

/** イリュージョンの特性を持てる種族か（Showdown の種族の特性に Illusion がある） */
export const canIllusion = (dex: any, species: string) => Object.values(dex.species.get(species).abilities ?? {}).some((a: any) => a === 'Illusion');
