"""画像の6匹を読む（docs/plan.md の EV-9）。

見本：サイトの「アイコンの登録」で、利用者がスクリーンショットから切り抜いたゲームのアイコン（data/env/icons/<id>.json）。
読み方：
  1. 見本ごとに、押した場所（画像の幅・高さに対する割合）を持っている。読む画像の縦横の比が、見本の画像と ASPECT_TOL 以内で同じなら、
     同じ場所を同じ大きさで切り抜く（同じ画面なら同じ場所にアイコンが出る、という見込み。違う画面ではアイコンが切り抜けず、外れになる）。
  2. 切り抜いたアイコンを、見本のアイコンすべてと比べる。右下の持ち物のマークの所を除き、24×24 に縮めた色の差の平均。
  3. いちばん近い見本との差が THRESH より小さく、2番目に近い「違う種族」の見本との差の比が MARGIN より小さいときだけ、その種族とする。
  4. 6匹すべてが決まり、6匹が違う種族のときだけ構築とする。
THRESH と MARGIN は、見本の画像を1枚ずつ外して残りで読む確かめ（--eval）で決める。

使い方：
  python3 tools/env/icons.py --eval                 見本の画像を1枚ずつ外して残りで読み、当たりを数える
  python3 tools/env/icons.py --read <画像>...       画像を読んで結果を出す
  python3 tools/env/icons.py --bluesky              .cache/env/bsky-images.json の画像を読み、構築を data/env/sns.json に足す
"""
import base64, io, json, os, sys, glob, urllib.request
import numpy as np
from PIL import Image

N = 24
ASPECT_TOL = 0.02
THRESH = float(os.environ.get('ICON_THRESH', '0.12'))
MARGIN = float(os.environ.get('ICON_MARGIN', '0.8'))


def load_samples(d='data/env/icons'):
    out = []
    for f in sorted(glob.glob(os.path.join(d, '*.json'))):
        s = json.load(open(f, encoding='utf-8'))
        s['icons'] = [Image.open(io.BytesIO(base64.b64decode(m['png']))).convert('RGB') for m in s['mons']]
        s['species'] = [m['species'] for m in s['mons']]
        out.append(s)
    return out


def feature(icon):
    """64×64 前後のアイコン → 右下の持ち物のマークを除いた 24×24 の色（0〜1）と、使う画素の印"""
    a = np.asarray(icon.convert('RGB').resize((N, N), Image.BILINEAR)).astype(np.float32) / 255.0
    yy, xx = np.mgrid[0:N, 0:N]
    keep = ~((xx >= N * 0.62) & (yy >= N * 0.62))
    return a, keep


def dist(f1, f2):
    a1, k = f1
    a2, _ = f2
    return float(np.abs(a1 - a2)[k].mean())


def crop_icons(img, layout):
    W, H = img.size
    side = layout['side'] * W
    out = []
    for x, y in layout['taps']:
        cx, cy = x * W, y * H
        out.append(img.crop((int(round(cx - side / 2)), int(round(cy - side / 2)), int(round(cx + side / 2)), int(round(cy + side / 2)))).resize((64, 64), Image.BILINEAR))
    return out


def classify(feat, refs):
    """refs：[(種族, 特徴)]。決まれば (種族, 差, 比)、決まらなければ (None, 差, 比)"""
    ds = sorted(((dist(feat, f), sp) for sp, f in refs), key=lambda x: x[0])
    if not ds:
        return None, 1.0, 1.0
    best_d, best_sp = ds[0]
    second = next((d for d, sp in ds[1:] if sp != best_sp), 1.0)
    ratio = best_d / max(second, 1e-6)
    ok = best_d < THRESH and ratio < MARGIN
    return (best_sp if ok else None), best_d, ratio


def read_image(img, samples):
    """画像の6匹を読む。合う画面（縦横の比）の見本ごとに試し、6匹が決まった最初の読みを返す。なければ None"""
    refs = [(sp, feature(ic)) for s in samples for sp, ic in zip(s['species'], s['icons'])]
    W, H = img.size
    tried = set()
    for s in samples:
        if abs((W / H) / (s['width'] / s['height']) - 1) > ASPECT_TOL:
            continue
        key = json.dumps([s['taps'], s['side']])
        if key in tried:
            continue
        tried.add(key)
        got = [classify(feature(ic), refs)[0] for ic in crop_icons(img, s)]
        if all(got) and len(set(got)) == 6:
            return got
    return None


def evaluate(samples):
    """見本の画像を1枚ずつ外し、残りの見本で、その画像の切り抜きを読む"""
    seen_ok = seen_n = unseen_rej = unseen_n = 0
    rows = []
    for i, s in enumerate(samples):
        rest = samples[:i] + samples[i + 1:]
        refs = [(sp, feature(ic)) for r in rest for sp, ic in zip(r['species'], r['icons'])]
        known = {sp for r in rest for sp in r['species']}
        for sp, ic in zip(s['species'], s['icons']):
            got, d, ratio = classify(feature(ic), refs)
            if sp in known:
                seen_n += 1
                seen_ok += got == sp
            else:
                unseen_n += 1
                unseen_rej += got is None
            rows.append((s['id'], sp, got, round(d, 4), round(ratio, 3), sp in known))
    return {'seen': seen_n, 'seenCorrect': seen_ok, 'unseen': unseen_n, 'unseenRejected': unseen_rej, 'rows': rows}


def main():
    args = sys.argv[1:]
    samples = load_samples()
    if '--eval' in args:
        r = evaluate(samples)
        print(f'見本の画像 {len(samples)}枚、アイコン {sum(len(s["species"]) for s in samples)}')
        print(f'ほかの見本にいる種族：{r["seen"]}匹のうち正しく読めた {r["seenCorrect"]}')
        print(f'ほかの見本にいない種族：{r["unseen"]}匹のうち「分からない」にできた {r["unseenRejected"]}（間違った種族にしなかった）')
        for row in r['rows']:
            print('  ', *row)
        return
    if '--read' in args:
        for f in args[args.index('--read') + 1:]:
            print(f, read_image(Image.open(f).convert('RGB'), samples))
        return
    if '--bluesky' in args:
        work = '.cache/env/bsky-images.json'
        if not os.path.exists(work) or not samples:
            print('読む画像がないか、見本がないので読まない')
            return
        todo = json.load(open(work, encoding='utf-8'))
        sns_file = 'data/env/sns.json'
        sns = json.load(open(sns_file, encoding='utf-8'))
        have = {t['url'] for t in sns['teams']}
        found = 0
        for t in todo:
            if t['url'] in have:
                continue
            for u in t['images']:
                try:
                    data = urllib.request.urlopen(urllib.request.Request(u, headers={'User-Agent': 'champions-env-collector'}), timeout=30).read()
                    got = read_image(Image.open(io.BytesIO(data)).convert('RGB'), samples)
                except Exception as e:
                    print('読めなかった', u, e)
                    continue
                if got:
                    ids = [''.join(c for c in sp.lower() if c.isalnum()) for sp in got]
                    sns['teams'].append({'url': t['url'], 'date': t['date'], 'species': ids, 'from': 'image'})
                    have.add(t['url'])
                    found += 1
                    print('画像から', t['date'], ids, t['url'])
                    break
        sns.setdefault('lastRun', {})['imageTeams'] = found
        sns['lastRun']['imagesRead'] = sum(len(t['images']) for t in todo)
        json.dump(sns, open(sns_file, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
        print(f'画像を読んだ投稿 {len(todo)}、6匹が読めた {found}')
        return
    print(__doc__)


if __name__ == '__main__':
    main()
