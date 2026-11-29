# Runes in play at the net's recorded decisions, by its own turns taken (Fable review 2026-11-29 table).
# usage: PYTHONPATH=python .venv/bin/python tools/runes-by-turn.py <run_dir> [n_files]   (newest files; read-only)
import sys, json, glob, os
import numpy as np
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'python'))
from riftzero.dataset import read_shard
from riftzero.wire import parse_obs
rd = sys.argv[1]; nf = int(sys.argv[2]) if len(sys.argv) > 2 else 40
schema = json.load(open(os.path.join(rd, 'schema.json')))
gi = {n: i for i, n in enumerate(schema['global']['names'])}
ai = {n: i for i, n in enumerate(schema['action']['names'])}
files = sorted(glob.glob(os.path.join(rd, 'shards', '*.rfs')), key=os.path.getmtime)[-nf:]
rows, opts, rune_opts, decs = [], 0, 0, 0
for f in files:
    for r in read_shard(f):
        o = parse_obs(r.frame); g = o.global_
        rows.append((round(g[gi['me:turnsTaken']] * 20), g[gi['me:runesInPlay']] * 12, g[gi['opp:runesInPlay']] * 12))
        a = o.actions; decs += 1; opts += a.shape[0]
        rune_opts += int(((a[:, ai['ability:runeExhaust']] > 0.5) | (a[:, ai['ability:runeRecycle']] > 0.5)).sum())
R = np.array(rows)
print(f'{rd}: {len(files)} files, {decs} decisions, {opts / max(1, decs):.2f} options/decision, rune options {rune_opts / max(1, opts):.1%}')
print('turns taken :', ' '.join(f'{t:5d}' for t in range(1, 8)))
print('my runes    :', ' '.join(f'{R[R[:, 0] == t, 1].mean():5.1f}' if (R[:, 0] == t).any() else '    -' for t in range(1, 8)))
print('opp runes   :', ' '.join(f'{R[R[:, 0] == t, 2].mean():5.1f}' if (R[:, 0] == t).any() else '    -' for t in range(1, 8)))
