// Bluesky の投稿から構築を集める（docs/plan.md の EV-8、規約は docs/season-import.md の EV-0）。毎日1回、env.yml から。
// ログインなしの検索（api.bsky.app の app.bsky.feed.searchPosts）で、決まった言葉を新しい順に読む。
// 1回の検索で読めるのは100件まで（2ページ目は 403）なので、日付（since・until）で WINDOW_DAYS 日ずつに区切る。100件に届いた区切りは半分に割って読み直す。
// 前の回に読んだ日の前の日から今日までを読む。初めての回と、間が空いたときは、最長 KEEP_DAYS 日さかのぼる。
// 文字にポケモンがちょうど6匹書かれた投稿を構築として data/env/sns.json に足す（src/env/sns.ts）。
// 保存するのは、投稿の場所（URL）・日付・6匹だけ。投稿の文字は保存しない。KEEP_DAYS 日より古いものは消す。
// 使い方：npx tsx tools/env/bluesky.ts
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { nameDict, teamFromText, isDoublesText } from '../../src/env/sns.ts';

// 2026-12-22：「構築」つきの3つの言葉では、最近7日の画像つき投稿が0件だった（9回続けて）。ゲームの名前だけの広い言葉にし、画像の中身で構築かどうかを見分ける
const QUERIES = ['ポケチャン', 'ポケモンチャンピオンズ', 'チャンピオンズ 構築'];
const KEEP_DAYS = 60, WINDOW_DAYS = 2, MAX_REQUESTS = 160, DAY = 86400000;
const API = 'https://api.bsky.app/xrpc/app.bsky.feed.searchPosts';
const toID = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export interface SnsTeam { url: string; date: string; species: string[]; images?: number; doubles?: boolean; from?: string }

async function search(q: string, since: number, until: number): Promise<{ posts: any[] }> {
  const u = new URL(API);
  u.searchParams.set('q', q); u.searchParams.set('limit', '100'); u.searchParams.set('sort', 'latest');
  u.searchParams.set('since', new Date(since).toISOString()); u.searchParams.set('until', new Date(until).toISOString());
  for (let i = 0; i < 3; i++) {
    const r = await fetch(u, { headers: { 'User-Agent': 'champions-env-collector' } });
    if (r.ok) return r.json();
    // 403・429・5xx は少し待ってやり直す（手元で、同じ問い合わせが 403 のあと 200 になった。2026-12-15）
    if (r.status < 500 && r.status !== 403 && r.status !== 429) throw new Error(`検索できませんでした：${r.status}`);
    await new Promise(res => setTimeout(res, 5000 * (i + 1)));
  }
  throw new Error('検索できませんでした（3回失敗）');
}

/** at://did/app.bsky.feed.post/rkey → https://bsky.app/profile/did/post/rkey */
const webUrl = (uri: string) => { const m = /^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([^/]+)$/.exec(uri); return m ? `https://bsky.app/profile/${m[1]}/post/${m[2]}` : uri; };

async function main() {
  const pool = JSON.parse(readFileSync('data/meta/pool.json', 'utf8')).sets as { species: string }[];
  const ja = JSON.parse(readFileSync('data/names/ja.json', 'utf8'));
  const dict = nameDict(new Set(pool.map(s => toID(s.species))), ja.species, ja.speciesAliases);
  const file = 'data/env/sns.json';
  const prev: SnsTeam[] = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).teams : [];
  const have = new Set(prev.map(t => t.url));
  let read = 0, withImages = 0, failed = 0, requests = 0, full = 0;
  const added: SnsTeam[] = [];
  // 画像つきの投稿は、tools/env/ocr_team.py と icons.py が画像の6匹を読む（EV-9）。画像の場所は作業用の置き場（.cache、リポジトリに入れない）にだけ書く
  const imagePosts = new Map<string, { url: string; date: string; images: string[]; doubles?: boolean }>();
  const seen = new Set<string>();
  const now = Date.now(), oldest = now - KEEP_DAYS * DAY;
  const last = existsSync(file) ? Date.parse(JSON.parse(readFileSync(file, 'utf8')).readUntil ?? '') : NaN;
  const from = Math.max(oldest, Number.isNaN(last) ? oldest : last - DAY);
  // 新しい日付から読む（途中で回数の上限に届いても、新しいものは読めているように）
  const windows: { q: string; a: number; b: number }[] = [];
  for (let b = now; b > from; b -= WINDOW_DAYS * DAY) for (const q of QUERIES) windows.push({ q, a: Math.max(from, b - WINDOW_DAYS * DAY), b });
  while (windows.length && requests < MAX_REQUESTS) {
    const w = windows.shift()!;
    let posts: any[];
    requests++;
    try { posts = (await search(w.q, w.a, w.b)).posts; } catch (e: any) { console.log(`「${w.q}」${new Date(w.a).toISOString().slice(0, 10)}〜：${e?.message ?? e}`); failed++; continue; }
    // 100件に届いたら、読めていない投稿があるかもしれないので半分に割る（1時間より短くはしない）
    if (posts.length >= 95 && w.b - w.a > DAY / 24) { full++; const m = (w.a + w.b) / 2; windows.unshift({ q: w.q, a: m, b: w.b }, { q: w.q, a: w.a, b: m }); }
    for (const post of posts) {
      const url = webUrl(post.uri);
      if (seen.has(url)) continue;
      seen.add(url); read++;
      const imgs: string[] = (post.embed?.images ?? post.embed?.media?.images ?? []).map((x: any) => x.fullsize).filter(Boolean);
      if (imgs.length) withImages++;
      if (have.has(url)) continue;
      const date = String(post.record?.createdAt ?? post.indexedAt).slice(0, 10), text = String(post.record?.text ?? '');
      const doubles = isDoublesText(text);
      // 画像があれば、文字に6匹が書かれていても画像も読む（持ち物・技まで分かるため）
      if (imgs.length) imagePosts.set(url, { url, date, images: imgs, ...(doubles ? { doubles } : {}) });
      const sp = teamFromText(text, dict);
      if (!sp) continue;
      have.add(url);
      added.push({ url, date, species: sp, ...(imgs.length ? { images: imgs.length } : {}), ...(doubles ? { doubles } : {}) });
    }
    await new Promise(res => setTimeout(res, 500));
  }
  if (windows.length) console.log(`検索の回数の上限（${MAX_REQUESTS}回）に届いたので、古いほうの ${windows.length}区切りを読まなかった`);
  const today = new Date().toISOString().slice(0, 10);
  const keep = [...prev, ...added].filter(t => (Date.parse(today) - Date.parse(t.date)) / 86400000 <= KEEP_DAYS);
  mkdirSync('data/env', { recursive: true });
  writeFileSync(file, JSON.stringify({
    note: 'Bluesky の投稿から読んだ構築（EV-8・EV-9b）。url は投稿の場所、species は種族 id、from が image-text のものは画像から読んだ構築で、mons に読めた持ち物・特性・技・能力ポイント・性格を持つ。doubles は投稿の文字からダブルと分かるもの（使わない）。投稿の文字・ニックネームは保存しない',
    updatedAt: new Date().toISOString(), queries: QUERIES,
    // 次の回は、ここの前の日から読む。検索が全部失敗したときは進めない
    readUntil: failed === requests ? (Number.isNaN(last) ? undefined : new Date(last).toISOString()) : new Date(now).toISOString(),
    lastRun: { requests, full, read, withImages, added: added.length, failed },
    teams: keep,
  }, null, 1) + '\n');
  mkdirSync('.cache/env', { recursive: true });
  writeFileSync('.cache/env/bsky-images.json', JSON.stringify([...imagePosts.values()]));
  if (failed === requests) throw new Error('どの言葉でも検索できませんでした');
  console.log(`Bluesky：検索 ${requests}回（${new Date(from).toISOString().slice(0, 10)}から）、読んだ投稿 ${read}（画像つき ${withImages}）、文字に6匹が書かれた新しい構築 ${added.length}、画像を読む投稿 ${imagePosts.size}、持っている構築 ${keep.length}`);
  for (const t of added) console.log(`  ${t.date} ${t.species.map(id => ja.species[id] ?? id).join('・')} ${t.url}`);
}

main().catch(e => { console.error(e); process.exit(1); });
