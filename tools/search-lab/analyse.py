#!/usr/bin/env python3
"""SEARCH LAB (job J11, review step S13; docs/ai/search-targets-2026-12.md): read the lab's searches.

  python3 tools/search-lab/analyse.py --positions pos.jsonl --flat ref.jsonl --rows rows.jsonl[,more.jsonl] \
      [--base base] [--ref768 ref768] [--json out.json] [--offline]

What it prints (every figure for the sample as drawn, for its two strata, for decisions with 9 or more options, and
re-weighted to the games' own mix of decisions: a position stands for pop / sampled decisions of its deck and stratum):

 1. NATS. How far the raw policy is from the mean of its own searches: KL(mean target || prior), for the noise arm
    named by --base. The mean of R targets is itself noisy and that inflates the KL by about c / R, so it is computed
    for R = 2, 4 and 8 searches and extrapolated (2 x KL_8 - KL_4). The review's rule is read on the extrapolated figure.
 2. RETEST. One target's distance from the prior (KL), the part of it that repeats (item 1) and the part that changes
    from search to search; how often two searches agree on the target's top option and on the move played.
 3. VALUE. Under the flat reference (every option the same number of simulations in the same worlds), the value of
    the raw policy's top option, of the move a search plays, of the mean of a target, and of the reference's own best
    option (picked on one half of the reference's simulations, valued on the other half: no winner's curse).
 4. ARMS. Each arm against the base arm of the same kind (noise / no noise), position by position: the difference in
    the reference value of the move played and of the target, with its standard error over positions.
 5. --offline: target-only variants. The target is recomputed from each base search's own visits and Q values under
    another cVisit / cScale / qShrink; the search and the move played are untouched.
"""
import argparse, json, math, sys
from collections import defaultdict
import numpy as np

def softmax(x):
    x = np.asarray(x, dtype=np.float64); e = np.exp(x - x.max()); return e / e.sum()

def kl(p, q):
    m = p > 0
    return float(np.sum(p[m] * np.log(p[m] / np.maximum(q[m], 1e-12))))

def target(lg, q, n, v0, cVisit=50.0, cScale=1.0, kappa=0.0, rescale=False):
    """mcts.ts search(), the Gumbel target: softmax(logits + sigma(completed Q))."""
    pri = softmax(lg); vis = n > 0
    sumN = n.sum(); pv = pri[vis].sum()
    vmix = (v0 + (sumN / pv) * float(np.sum(pri[vis] * q[vis]))) / (1 + sumN) if sumN > 0 and pv > 0 else v0
    quse = np.where(vis, (n * np.where(vis, q, 0.0) + kappa * vmix) / np.maximum(n + kappa, 1e-9), vmix)
    if rescale:
        lo, hi = quse.min(), quse.max(); q01 = (quse - lo) / max(hi - lo, 1e-8)
    else:
        q01 = (quse + 1) / 2
    return softmax(lg + (cVisit + n.max()) * cScale * q01)

def load(args):
    pos = {}
    for l in open(args.positions):
        if l.strip():
            p = json.loads(l); pos[p['id']] = p
    cnt = defaultdict(int)
    for p in pos.values(): cnt[(p['deck'], p['stratum'])] += 1
    for p in pos.values(): p['w'] = p['pop'] / cnt[(p['deck'], p['stratum'])]
    ref = {}
    if args.flat:
        for f in args.flat.split(','):
            for l in open(f):
                if not l.strip(): continue
                r = json.loads(l)
                if r['p'] not in pos: continue
                v = np.array([[np.nan if x is None else x for x in row] for row in r['vals']], dtype=np.float64)
                ref[r['p']] = v
    arms = defaultdict(lambda: defaultdict(list))
    for f in args.rows.split(','):
        for l in open(f):
            if not l.strip(): continue
            try: r = json.loads(l)
            except json.JSONDecodeError: continue
            if r['p'] not in pos: continue
            r['lg'] = np.array(r['lg'], dtype=np.float64); r['n'] = np.array(r['n'], dtype=np.float64)
            r['q'] = np.array([np.nan if x is None else x for x in r['q']], dtype=np.float64); r['pol'] = np.array(r['pol'], dtype=np.float64)
            arms[r['arm']][r['p']].append(r)
    for a in arms.values():
        for rs in a.values(): rs.sort(key=lambda r: r['rep'])
    return pos, ref, arms

class Ref:
    """Reference values of one position's options: all simulations, and the two halves (even / odd worlds)."""
    def __init__(self, v):
        with np.errstate(all='ignore'):
            import warnings
            with warnings.catch_warnings():
                warnings.simplefilter('ignore')
                self.q = np.nanmean(v, axis=1); self.a = np.nanmean(v[:, 0::2], axis=1); self.b = np.nanmean(v[:, 1::2], axis=1)
                self.sd = np.nanstd(v, axis=1)
        self.ok = np.isfinite(self.q) & np.isfinite(self.a) & np.isfinite(self.b)
        lo = np.nanmin(self.q) if np.any(self.ok) else 0.0
        for x in (self.q, self.a, self.b): x[~self.ok] = lo - 1.0   # a rolled-back option is not a move
        self.v = v
    def best(self):
        """the reference's own best option, without the winner's curse: picked on one half, valued on the other"""
        return 0.5 * (self.b[int(np.argmax(self.a))] + self.a[int(np.argmax(self.b))])

BRIEF = False
def groups(pos):
    if BRIEF: return {'all (sample)': lambda p: True, '9+ options': lambda p: p['n'] >= 9, '2-8 options': lambda p: p['n'] < 9}
    g = {'all (sample)': lambda p: True, 'wide': lambda p: p['stratum'] == 'wide', 'other': lambda p: p['stratum'] == 'other',
         '9+ options': lambda p: p['n'] >= 9, '2-8 options': lambda p: p['n'] < 9, '2 options': lambda p: p['n'] == 2}
    return g

def mean_se(xs, ws=None):
    xs = np.asarray(xs, dtype=np.float64)
    if len(xs) == 0: return float('nan'), float('nan')
    if ws is None: return float(xs.mean()), float(xs.std(ddof=1) / math.sqrt(len(xs))) if len(xs) > 1 else float('nan')
    ws = np.asarray(ws, dtype=np.float64); ws = ws / ws.sum()
    m = float(np.sum(ws * xs)); se = math.sqrt(float(np.sum(ws ** 2 * (xs - m) ** 2)))
    return m, se

def fmt(m, se, d=4): return f"{m:+.{d}f} ± {se:.{d}f}" if se == se else f"{m:+.{d}f}"

def table(title, pos, per_pos, cols, out):
    """per_pos: id -> dict col -> value. Prints mean ± SE per group and the natural-mix re-weighting."""
    print(f"\n{title}")
    hdr = f"{'group':<22}{'n':>5}  " + '  '.join(f"{c:>20}" for c in cols)
    print(hdr)
    res = {}
    gs = groups(pos)
    for name, fn in list(gs.items()) + [('natural mix', None)]:
        ids = [i for i in per_pos if (fn is None or fn(pos[i]))]
        if not ids: continue
        ws = [pos[i]['w'] for i in ids] if fn is None else None
        cells = []; res[name] = {'n': len(ids)}
        for c in cols:
            vals = [per_pos[i][c] for i in ids if per_pos[i].get(c) is not None and per_pos[i][c] == per_pos[i][c]]
            w2 = [pos[i]['w'] for i in ids if per_pos[i].get(c) is not None and per_pos[i][c] == per_pos[i][c]] if fn is None else None
            m, se = mean_se(vals, w2); cells.append(f"{fmt(m, se):>20}"); res[name][c] = [m, se]
        print(f"{name:<22}{len(ids):>5}  " + '  '.join(cells))
    out[title] = res

def nats(pos, arms, base, out):
    per = {}
    for pid, rs in arms[base].items():
        pri = softmax(rs[0]['lg']); R = len(rs)
        d = {}
        for k in (1, 2, 4, 8, 16):
            if k > R: continue
            # disjoint blocks of k searches: the mean target of each block against the prior
            blocks = [rs[j:j + k] for j in range(0, R - k + 1, k)]
            d[f'KL_{k}'] = float(np.mean([kl(np.mean([r['pol'] for r in b], axis=0), pri) for b in blocks]))
        ks = sorted(int(x[3:]) for x in d)
        if len(ks) >= 2 and ks[-1] == 2 * ks[-2]: d['KL_inf'] = 2 * d[f'KL_{ks[-1]}'] - d[f'KL_{ks[-2]}']
        d['one target'] = d['KL_1']
        if 'KL_inf' in d: d['changes'] = d['KL_1'] - d['KL_inf']
        # cross-entropy of the prior against the targets is linear in the target, so it has no such bias
        d['CE'] = float(np.mean([-np.sum(r['pol'] * np.log(np.maximum(pri, 1e-12))) for r in rs]))
        d['H prior'] = float(-np.sum(pri * np.log(np.maximum(pri, 1e-12))))
        tops = [int(np.argmax(r['pol'])) for r in rs]; ch = [r['c'] for r in rs]
        pairs = [(a, b) for a in range(R) for b in range(a + 1, R)]
        d['same top'] = float(np.mean([tops[a] == tops[b] for a, b in pairs])) if pairs else float('nan')
        d['same move'] = float(np.mean([ch[a] == ch[b] for a, b in pairs])) if pairs else float('nan')
        d['top = prior top'] = float(np.mean([t == int(np.argmax(pri)) for t in tops]))
        per[pid] = d
    cols = [c for c in ('KL_1', 'KL_2', 'KL_4', 'KL_8', 'KL_16', 'KL_inf') if any(c in v for v in per.values())]
    table(f"1. NATS: KL(mean of R targets || prior), arm '{base}' (KL_inf = extrapolated to many searches)", pos, per, cols, out)
    table(f"2. RETEST, arm '{base}': one target's KL from the prior, the part that changes between searches, agreement", pos, per,
          ['one target', 'changes', 'same top', 'same move', 'top = prior top'], out)

def value(pos, ref, arms, names, out):
    for name in names:
        per = {}
        for pid, rs in arms[name].items():
            if pid not in ref: continue
            R = Ref(ref[pid]); pri = softmax(rs[0]['lg'])
            jp = float(np.sum(pri * R.q))
            per[pid] = {'prior top': R.q[int(np.argmax(pri))] - jp, 'move played': float(np.mean([R.q[r['c']] for r in rs])) - jp,
                        'target': float(np.mean([np.sum(r['pol'] * R.q) for r in rs])) - jp, 'reference best': R.best() - jp,
                        'target top': float(np.mean([R.q[int(np.argmax(r['pol']))] for r in rs])) - jp}
        table(f"3. VALUE under the flat reference, minus the raw policy's own mix, arm '{name}'", pos, per,
              ['prior top', 'move played', 'target top', 'target', 'reference best'], out)

def versus(pos, ref, arms, base, names, out, what):
    """One line per arm: the arm minus the base arm, position by position (mean over the repeats both have)."""
    key = 'target' if what == 'target' else 'move'
    print(f"\n4. ARMS minus '{base}': reference value of the {'target' if key == 'target' else 'move played'} (mean ± SE over positions; * = beyond 2 SE)")
    print(f"{'arm':<10}{'9+ options':>20}{'2-8 options':>20}{'all (sample)':>20}{'natural mix':>20}{'differ':>8}{'same top':>9}{'evals':>7}")
    res = {}
    for name in names:
        if name == base: continue
        per = {}
        for pid, rs in arms[name].items():
            if pid not in ref or pid not in arms[base]: continue
            R = Ref(ref[pid]); bs = arms[base][pid]; k = min(len(rs), len(bs))
            if k == 0: continue
            tops = [int(np.argmax(r['pol'])) for r in rs] if key == 'target' else [r['c'] for r in rs]
            n = len(tops)
            per[pid] = {'d': float(np.mean([np.sum((rs[j]['pol'] - bs[j]['pol']) * R.q) for j in range(k)])) if key == 'target' else float(np.mean([R.q[rs[j]['c']] - R.q[bs[j]['c']] for j in range(k)])),
                        'differ': float(np.mean([rs[j]['c'] != bs[j]['c'] for j in range(k)])),
                        'same': float(np.mean([tops[a] == tops[b] for a in range(n) for b in range(a + 1, n)])) if n > 1 else float('nan'),
                        'evals': float(np.mean([r['ev'] for r in rs[:k]]) / max(1e-9, np.mean([r['ev'] for r in bs[:k]])))}
        cells = []; res[name] = {}
        for label, fn in (('9+', lambda p: p['n'] >= 9), ('2-8', lambda p: p['n'] < 9), ('all', lambda p: True), ('natural', None)):
            ids = [i for i in per if fn is None or fn(pos[i])]
            m, se = mean_se([per[i]['d'] for i in ids], [pos[i]['w'] for i in ids] if fn is None else None)
            res[name][label] = [m, se, len(ids)]
            cells.append(f"{fmt(m, se)}{'*' if se == se and abs(m) > 2 * se else ' '}")
        res[name]['differ'] = float(np.mean([v['differ'] for v in per.values()])) if per else None
        res[name]['same'] = float(np.nanmean([v['same'] for v in per.values()])) if per else None
        res[name]['evals'] = float(np.mean([v['evals'] for v in per.values()])) if per else None
        print(f"{name:<10}" + ''.join(f"{c:>20}" for c in cells) + f"{res[name]['differ']:>8.3f}{res[name]['same']:>9.3f}{res[name]['evals']:>7.2f}")
    out[f'versus {base} ({key})'] = res

OFFLINE = [('base (recomputed)', {}), ('cScale 0.5', {'cScale': 0.5}), ('cScale 0.25', {'cScale': 0.25}), ('cScale 0.1', {'cScale': 0.1}),
           ('cVisit 20', {'cVisit': 20}), ('cVisit 0', {'cVisit': 0}), ('qShrink 1', {'kappa': 1}), ('qShrink 2', {'kappa': 2}), ('qShrink 4', {'kappa': 4}),
           ('qShrink 8', {'kappa': 8}), ('qShrink 16', {'kappa': 16}), ('cVisit 0 + qShrink 4', {'cVisit': 0, 'kappa': 4}),
           ('rescale, cScale 0.1', {'rescale': True, 'cScale': 0.1}), ('cScale 2', {'cScale': 2.0})]

def offline(pos, ref, arms, base, out):
    worst = 0.0
    res = {}
    print(f"\n5. TARGET-ONLY variants, recomputed from the searches of arm '{base}' (the search and its move unchanged)")
    print(f"{'variant':<24}{'target value, all':>22}{'9+ options':>22}{'2-8 options':>22}{'KL_inf':>9}{'changes':>9}{'same top':>9}")
    for label, kw in OFFLINE:
        dv = defaultdict(list); klinf = []; chg = []; same = []
        for pid, rs in arms[base].items():
            if pid not in ref: continue
            R = Ref(ref[pid]); pri = softmax(rs[0]['lg'])
            ts = [target(r['lg'], np.nan_to_num(r['q']), r['n'], r['v0'], **kw) for r in rs]
            if not kw: worst = max(worst, max(float(np.max(np.abs(t - r['pol']))) for t, r in zip(ts, rs)))
            d = float(np.mean([np.sum((t - r['pol']) * R.q) for t, r in zip(ts, rs)]))
            dv['all'].append(d); dv['9+' if pos[pid]['n'] >= 9 else '2-8'].append(d)
            n = len(ts)
            if n >= 4:
                k8 = kl(np.mean(ts, axis=0), pri); h = n // 2
                k4 = 0.5 * (kl(np.mean(ts[:h], axis=0), pri) + kl(np.mean(ts[h:2 * h], axis=0), pri))
                k1 = float(np.mean([kl(t, pri) for t in ts]))
                klinf.append(2 * k8 - k4); chg.append(k1 - (2 * k8 - k4))
            tops = [int(np.argmax(t)) for t in ts]
            same.append(np.mean([tops[a] == tops[b] for a in range(n) for b in range(a + 1, n)]) if n > 1 else np.nan)
        cells = [fmt(*mean_se(dv[k])) for k in ('all', '9+', '2-8')]
        print(f"{label:<24}{cells[0]:>22}{cells[1]:>22}{cells[2]:>22}{np.mean(klinf) if klinf else float('nan'):>9.3f}{np.mean(chg) if chg else float('nan'):>9.3f}{np.nanmean(same):>9.3f}")
        res[label] = {k: mean_se(dv[k]) for k in dv} | {'KL_inf': float(np.mean(klinf)) if klinf else None, 'changes': float(np.mean(chg)) if chg else None, 'same top': float(np.nanmean(same))}
    print(f"   (check: the recomputed base target differs from the recorded one by at most {worst:.4f} in any option)")
    out['offline'] = res

def bydeck(pos, ref, arms, base, base_e, out):
    """One line per decider's deck, in the games' own mix of its two strata: nats, retest, and what the search adds."""
    print(f"\n6. BY DECK (own mix of the deck's decisions): KL_inf and agreement of '{base}'; reference value of the move of '{base_e}' minus the policy's top option")
    print(f"{'deck':<18}{'n':>4}{'KL_inf':>18}{'same top':>10}{'move - prior top':>22}")
    res = {}
    for deck in sorted({p['deck'] for p in pos.values()}):
        ids = [i for i in arms[base] if pos[i]['deck'] == deck]
        if not ids: continue
        w = [pos[i]['w'] for i in ids]; kls = []; same = []; gain = []; wg = []
        for i in ids:
            rs = arms[base][i]; pri = softmax(rs[0]['lg']); R = len(rs)
            if R >= 4:
                h = R // 2
                k8 = kl(np.mean([r['pol'] for r in rs[:2 * h]], axis=0), pri)
                k4 = 0.5 * (kl(np.mean([r['pol'] for r in rs[:h]], axis=0), pri) + kl(np.mean([r['pol'] for r in rs[h:2 * h]], axis=0), pri))
                kls.append(2 * k8 - k4)
            else: kls.append(float('nan'))
            tops = [int(np.argmax(r['pol'])) for r in rs]
            same.append(np.mean([tops[a] == tops[b] for a in range(R) for b in range(a + 1, R)]) if R > 1 else np.nan)
            if i in ref and i in arms.get(base_e, {}):
                Rf = Ref(ref[i]); gain.append(float(np.mean([Rf.q[r['c']] for r in arms[base_e][i]])) - Rf.q[int(np.argmax(pri))]); wg.append(pos[i]['w'])
        m, se = mean_se(kls, w); ms, _ = mean_se(same, w); mg, sg = mean_se(gain, wg) if gain else (float('nan'), float('nan'))
        res[deck] = {'n': len(ids), 'KL_inf': [m, se], 'same top': ms, 'gain': [mg, sg]}
        print(f"{deck:<18}{len(ids):>4}{fmt(m, se, 3):>18}{ms:>10.3f}{fmt(mg, sg):>22}")
    out['by deck'] = res

def refcheck(pos, ref, arms, name768, out):
    """The flat reference against itself (its two halves) and against the brief's reference (3 x 768, no noise)."""
    per = {}
    for pid, v in ref.items():
        R = Ref(v); k = v.shape[1]
        with np.errstate(all='ignore'):
            se = np.nanstd(v, axis=1, ddof=1) / math.sqrt(k)
            top2 = np.argsort(-R.q)[:2]
            d = v[top2[0]] - v[top2[1]]
        per[pid] = {'option SE': float(np.nanmean(se[R.ok])), 'top-2 gap': float(R.q[top2[0]] - R.q[top2[1]]), 'gap SE (paired)': float(np.nanstd(d, ddof=1) / math.sqrt(np.sum(np.isfinite(d)))),
                    'halves agree': float(int(np.argmax(R.a)) == int(np.argmax(R.b))), 'spread of Q': float(np.std(R.q[R.ok]))}
        if name768 and pid in arms.get(name768, {}):
            rs = arms[name768][pid]
            n = np.sum([r['n'] for r in rs], axis=0); w = np.sum([r['n'] * np.nan_to_num(r['q']) for r in rs], axis=0)
            q7 = np.where(n > 0, w / np.maximum(n, 1), np.nan); m = (n >= 24) & R.ok
            if m.sum() >= 3: per[pid]['corr with 768'] = float(np.corrcoef(q7[m], R.q[m])[0, 1]) if np.std(q7[m]) > 0 and np.std(R.q[m]) > 0 else float('nan')
            per[pid]['768 top in flat'] = float(R.q[int(np.nanargmax(np.where(n > 0, q7, -9)))] - np.max(R.q))
            per[pid]['flat top in 768'] = float(q7[int(np.argmax(R.q))] - np.nanmax(q7)) if n[int(np.argmax(R.q))] > 0 else float('nan')
    cols = ['option SE', 'spread of Q', 'top-2 gap', 'gap SE (paired)', 'halves agree'] + (['corr with 768', '768 top in flat', 'flat top in 768'] if name768 else [])
    table('0. THE REFERENCE: its own noise, and against 3 x 768 simulations of today\'s search', pos, per, cols, out)

def targets(pos, ref, arms, base, names, out):
    """2026-12-29 (search-arm re-test): what an arm changes in what training sees. Per noise arm, next to the base arm:
    the target's entropy, its KL from the prior, its largest probability, how often two searches agree on its top
    option; and the search value `v` (v_mix: with train.valueTargetQ the value head is trained on a blend of it and
    the game's result): its mean, its spread between the searches of one position, and its root-mean-square distance
    from the flat reference's value of the raw policy's own mix. Then arm minus base, position by position."""
    def stats(rs, R, pri):
        H = [float(-np.sum(r['pol'] * np.log(np.maximum(r['pol'], 1e-12)))) for r in rs]
        tops = [int(np.argmax(r['pol'])) for r in rs]; n = len(rs)
        v = np.array([r['v'] for r in rs], dtype=np.float64)
        d = {'entropy': float(np.mean(H)), 'KL from prior': float(np.mean([kl(r['pol'], pri) for r in rs])), 'max prob': float(np.mean([r['pol'].max() for r in rs])),
             'same top': float(np.mean([tops[a] == tops[b] for a in range(n) for b in range(a + 1, n)])) if n > 1 else float('nan'),
             'v': float(v.mean()), 'v sd': float(v.std(ddof=1)) if n > 1 else float('nan'), 'evals': float(np.mean([r['ev'] for r in rs]))}
        if R is not None:
            jp = float(np.sum(pri * np.where(R.ok, R.q, 0.0)) / max(1e-9, float(np.sum(pri[R.ok]))))
            d['v - ref'] = float(v.mean() - jp); d['v sq err'] = float(np.mean((v - jp) ** 2))
        return d
    cols = ['entropy', 'KL from prior', 'max prob', 'same top', 'v', 'v sd', 'v - ref', 'v sq err', 'evals']
    perb = {pid: stats(rs, Ref(ref[pid]) if pid in ref else None, softmax(rs[0]['lg'])) for pid, rs in arms[base].items()}
    table(f"7. TRAINING TARGETS, arm '{base}': the policy target and the search value v (v sq err: squared distance from the reference value of the policy's own mix)", pos, perb, cols, out)
    for name in names:
        if name == base: continue
        per = {}
        for pid, rs in arms[name].items():
            if pid not in perb: continue
            a = stats(rs, Ref(ref[pid]) if pid in ref else None, softmax(rs[0]['lg']))
            per[pid] = {c: a[c] - perb[pid][c] for c in cols if c in a and c in perb[pid]}
        table(f"7. TRAINING TARGETS, arm '{name}' minus '{base}'", pos, per, cols, out)

def versus768(pos, arms, base, names, name768, out, what, minv=1):
    """2026-12-29: the arms against the base arm under the brief's reference: the visit-weighted Q of the 768-simulation
    searches of today's eval search (arm `name768`). An option those searches never simulated has no value there: a
    pair of repeats is dropped when either move has none (move), and such options count at the lowest value (target)."""
    key = 'target' if what == 'target' else 'move'
    print(f"\n8. ARMS minus '{base}' under the 768-simulation reference ('{name768}'): value of the {'target' if key == 'target' else 'move played'} (mean ± SE over positions; * = beyond 2 SE)")
    print(f"{'arm':<10}{'9+ options':>20}{'2-8 options':>20}{'all (sample)':>20}{'natural mix':>20}{'positions':>10}{'dropped':>9}")
    res = {}
    for name in names:
        if name == base: continue
        per = {}; dropped = 0; tot = 0
        for pid, rs in arms[name].items():
            if pid not in arms.get(name768, {}) or pid not in arms[base]: continue
            r7 = arms[name768][pid]
            n = np.sum([r['n'] for r in r7], axis=0); w = np.sum([r['n'] * np.nan_to_num(r['q']) for r in r7], axis=0)
            ok = n >= minv; q7 = np.where(ok, w / np.maximum(n, 1), np.nan)
            if not ok.any(): continue
            bs = arms[base][pid]; k = min(len(rs), len(bs)); ds = []
            for j in range(k):
                tot += 1
                if key == 'target':
                    ds.append(float(np.sum((rs[j]['pol'] - bs[j]['pol']) * np.where(ok, q7, np.nanmin(q7)))))
                elif ok[rs[j]['c']] and ok[bs[j]['c']]: ds.append(float(q7[rs[j]['c']] - q7[bs[j]['c']]))
                else: dropped += 1
            if ds: per[pid] = float(np.mean(ds))
        cells = []; res[name] = {}
        for label, fn in (('9+', lambda p: p['n'] >= 9), ('2-8', lambda p: p['n'] < 9), ('all', lambda p: True), ('natural', None)):
            ids = [i for i in per if fn is None or fn(pos[i])]
            m, se = mean_se([per[i] for i in ids], [pos[i]['w'] for i in ids] if fn is None else None)
            res[name][label] = [m, se, len(ids)]
            cells.append(f"{fmt(m, se)}{'*' if se == se and abs(m) > 2 * se else ' '}")
        res[name]['dropped'] = dropped / max(1, tot)
        print(f"{name:<10}" + ''.join(f"{c:>20}" for c in cells) + f"{len(per):>10}{res[name]['dropped']:>9.3f}")
    out[f'versus {base} under {name768} ({key})'] = res

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--positions', required=True); ap.add_argument('--flat'); ap.add_argument('--rows', required=True)
    ap.add_argument('--base', default='base'); ap.add_argument('--base-eval', default='base-e'); ap.add_argument('--ref768', default='')
    ap.add_argument('--json'); ap.add_argument('--offline', action='store_true'); ap.add_argument('--brief', action='store_true'); ap.add_argument('--decks', action='store_true'); ap.add_argument('--targets', action='store_true')
    args = ap.parse_args()
    global BRIEF; BRIEF = args.brief
    pos, ref, arms = load(args)
    out = {}
    print(f"{len(pos)} positions, {len(ref)} with a flat reference; arms: " + ', '.join(f"{a} ({sum(len(v) for v in arms[a].values())})" for a in sorted(arms)))
    if ref: refcheck(pos, ref, arms, args.ref768, out)
    if args.base in arms: nats(pos, arms, args.base, out)
    noise = sorted(a for a in arms if arms[a] and next(iter(arms[a].values()))[0]['noise'] and a != args.ref768)
    plain = sorted(a for a in arms if arms[a] and not next(iter(arms[a].values()))[0]['noise'] and a != args.ref768)
    if ref:
        value(pos, ref, arms, [a for a in (args.base, args.base_eval) if a in arms] + [a for a in arms if a.startswith('base') and a not in (args.base, args.base_eval)], out)
        if args.base in arms:
            versus(pos, ref, arms, args.base, [a for a in noise if not a.startswith('base')], out, 'target')
            versus(pos, ref, arms, args.base, [a for a in noise if not a.startswith('base')], out, 'move')
        if args.base_eval in arms: versus(pos, ref, arms, args.base_eval, [a for a in plain if not a.startswith('base')], out, 'move')
        if args.offline and args.base in arms: offline(pos, ref, arms, args.base, out)
    if args.decks and args.base in arms: bydeck(pos, ref, arms, args.base, args.base_eval, out)
    if args.targets and args.base in arms: targets(pos, ref, arms, args.base, [a for a in noise if not a.startswith('base')], out)
    if args.ref768 and args.ref768 in arms:
        if args.base in arms: versus768(pos, arms, args.base, [a for a in noise if not a.startswith('base')], args.ref768, out, 'target')
        if args.base_eval in arms: versus768(pos, arms, args.base_eval, [a for a in plain if not a.startswith('base')], args.ref768, out, 'move')
    if args.json: json.dump(out, open(args.json, 'w'), indent=1)

if __name__ == '__main__':
    main()
