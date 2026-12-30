// SNS の投稿の文字から、構築の6匹を読む（docs/plan.md の EV-8）。
// 読み方：投稿の文字の中のポケモンの名前（日本語名・別名・「メガ」をつけた名前）を、長い名前から先に探す。
// 違うポケモンがちょうど6匹見つかった投稿だけを構築とする（7匹以上は、構築以外の話も混じっていると見て使わない。5匹以下は足りない）。
// 略した呼び方（「ガブ」等）は読まない（どの略し方が使われるかを確かめていないため）。

const kata = (s: string) => s.normalize('NFKC').replace(/[ぁ-ゖ]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60));

export interface NameDict { names: [string, string][] }

/** 名前の辞書を作る。jp：種族 id → 日本語名、aliases：種族 id → 別名の一覧。ids：読む種族（構築の集まりで使える種族） */
export function nameDict(ids: Iterable<string>, jp: Record<string, string>, aliases: Record<string, string[]> = {}): NameDict {
  const m = new Map<string, string>();
  for (const id of ids) {
    const ns = [jp[id], ...(aliases[id] ?? [])].filter(Boolean) as string[];
    for (const n of ns) { const k = kata(n); m.set(k, id); m.set(`メガ${k}`, id); }
  }
  // 長い名前から先に（「キュウコン」より「アローラキュウコン」を先に当てる）
  return { names: [...m].sort((a, b) => b[0].length - a[0].length) };
}

/** 文字の中に出てくる種族 id を、出てきた順に（同じ種族は1回） */
export function findSpecies(text: string, dict: NameDict): string[] {
  let t = kata(text);
  const hits: { at: number; id: string }[] = [];
  for (const [name, id] of dict.names) {
    let i = t.indexOf(name);
    while (i >= 0) {
      hits.push({ at: i, id });
      // 当たったところを消して、短い名前がその中で当たらないようにする
      t = t.slice(0, i) + '\u0000'.repeat(name.length) + t.slice(i + name.length);
      i = t.indexOf(name, i + name.length);
    }
  }
  const out: string[] = [];
  for (const h of hits.sort((a, b) => a.at - b.at)) if (!out.includes(h.id)) out.push(h.id);
  return out;
}

/** 投稿の文字が構築（違うポケモンちょうど6匹）なら、その6匹。違えば null */
export function teamFromText(text: string, dict: NameDict): string[] | null {
  const sp = findSpecies(text, dict);
  return sp.length === 6 ? sp : null;
}

/** 投稿の文字から、ダブルバトルの話と分かるか */
export const isDoublesText = (text: string): boolean => /ダブル(?!ウイング|アタック|チョップ)|VGC|doubles/i.test(text.normalize('NFKC'));

// まもる系の技と、味方がいないと意味のない技（シングルの上位構築206件〔M-7〕で、まもる系を持つポケモンが3匹以上なのは2件、下の技は0件。2026-12-22）
const PROTECT = new Set(['protect', 'detect', 'spikyshield', 'kingsshield', 'silktrap', 'burningbulwark', 'banefulbunker']);
const ALLY = new Set(['followme', 'ragepowder', 'helpinghand', 'allyswitch', 'coaching', 'wideguard', 'quickguard', 'decorate']);
/** 6匹の技から、ダブルの構築と見えるか */
export function looksDoubles(mons: { moves?: string[] }[]): boolean {
  const mv = mons.map(m => m.moves ?? []);
  const prot = mv.filter(l => l.some(x => PROTECT.has(x))).length;
  return prot >= 3 || mv.flat().some(x => ALLY.has(x)) || (prot >= 2 && mv.flat().includes('tailwind'));
}
