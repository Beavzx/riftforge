#!/usr/bin/env python3
"""epyc-3 WP2 (docs/ai/epyc-3-spec.md §4.4): card text embeddings for the static card table.

Run once by hand (never at training time), from its own venv, isolated, at low priority, one thread:

    nice -n 19 .venv-embed/bin/python -I tools/card-text-embed.py run            # embed, gate report, no files written
    nice -n 19 .venv-embed/bin/python -I tools/card-text-embed.py run --write    # ... and write data/card-text-*.json
    nice -n 19 .venv-embed/bin/python -I tools/card-text-embed.py update         # embed only cards without a vector

Model: thenlper/gte-small at a pinned commit, loaded from safetensors in fp32 from its own directory
(~/.cache/riftforge-embed/<revision>/: config.json, tokenizer files, model.safetensors), offline, no trust_remote_code.
Only the public rules text of data/cards.json goes through the model. Mean pooling + L2 normalisation, one card per forward
pass (no padding, so a vector does not depend on its batch), CPU fp32, deterministic algorithms.

Reduction: PCA (float64 SVD) fitted once on all cards with text, sign of each component fixed (largest-magnitude loading
positive), outputs divided by the standard deviation of component 0, rounded to 1e-4. Mean and components are stored in
data/card-text-pca.json and never refitted (`update` reuses them).

Gate (printed by `run`; the vectors are committed only after it): (1) neighbour sanity list + pair tests on card sentences,
(2) mean Jaccard of fx:* verb sets between each card and its 5 text neighbours must beat a TF-IDF + SVD baseline, otherwise the
TF-IDF/SVD vectors are written instead, (3) cross-validated ridge R^2 from [v1 static + fx] to the text dims (flag above ~0.8),
neighbour retention 384-d -> k-d (>= 0.6; 16 dims are used if they pass, else 32).

This module imports only the standard library and numpy at top level (the tests import it from the training venv).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
CARDS = ROOT / "data" / "cards.json"
OUT_EMB = ROOT / "data" / "card-text-embeddings.json"
OUT_PCA = ROOT / "data" / "card-text-pca.json"
FX_FILE = ROOT / "data" / "card-effect-features.json"
SCHEMA_V1 = ROOT / "python" / "riftnet" / "schema.json"

MODEL = "thenlper/gte-small"
REVISION = "17e1f347d17fe144873b1201da91788898c639cd"
FALLBACK = ("sentence-transformers/all-MiniLM-L6-v2", "1110a243fdf4706b3f48f1d95db1a4f5529b4d41")
# sha256 of model.safetensors at REVISION (equal to the Hugging Face LFS etag, checked at download on 2026-11-30)
MODEL_SHA256 = {REVISION: "9a1eb90bbac323ea08aa5629b624fe6ae75db121b904799c2266a1e2c2de22d2"}
MODEL_FILES = ("config.json", "tokenizer.json", "tokenizer_config.json", "vocab.txt", "special_tokens_map.json", "model.safetensors")
PREPROCESSING = "v1"
ROUND = 4                        # outputs rounded to 1e-4
DRIFT_TOL = 2e-4                 # `update`: max allowed difference when re-embedding stored cards
N_NEIGHBOURS = 5


def model_dir(revision: str = REVISION) -> Path:
    return Path(os.path.expanduser("~/.cache/riftforge-embed")) / revision


# ------------------------------------------------------------------------------------------------------------------------------
# Text normalisation (spec §4.4)
# ------------------------------------------------------------------------------------------------------------------------------

_SYMBOLS = [
    (re.compile(r"\[(?:T|E)\]"), "exhaust"),          # tools/analyze-cards.ts: [T] -> [E] (exhaust)
    (re.compile(r"\[(?:S|M)\]"), "Might"),            # [S] -> [M] (Might)
    (re.compile(r"\[(?:A|C)\]"), "power"),            # [A] any power, [C] power of the card's domain
    (re.compile(r"\[(\d+)\]"), r"\1 energy"),          # [n] -> "n energy"
    (re.compile(r"\[>>?\]"), ":"),                      # [>] -> ":" ([>>] likewise)
    (re.compile(r"\[([^\]]*)\]"), r"\1"),              # remaining brackets stripped: [Disarm] -> Disarm
]
_SELF = {"Unit": "this unit", "Gear": "this gear", "Legend": "this legend", "Battlefield": "this battlefield", "Spell": "this spell",
         "Rune": "this rune", "Token": "this unit"}


def _self_refs(t: str, me: str) -> str:
    t = re.sub(r"\bI'm\b", f"{me} is", t)
    t = re.sub(r"\bI've\b", f"{me} has", t)
    t = re.sub(r"\bI\b", me, t)
    t = re.sub(r"\b[Mm]e\b", me, t)
    t = re.sub(r"\bmy\b", f"{me}'s", t)
    t = re.sub(r"\bMy\b", f"{me[0].upper()}{me[1:]}'s", t)
    t = re.sub(r"\b(from|to|than) here\b", r"\1 this battlefield", t)
    t = re.sub(r"\bhere\b", "at this battlefield", t)
    return t


def _symbols(t: str) -> str:
    t = re.sub(r"\](?=\[(?!>))", "] ", t)            # "[1][A]" -> "1 energy power" (but "[Reaction][>]" -> "Reaction:")
    for rx, sub in _SYMBOLS:
        t = rx.sub(sub, t)
    return t


def normalise(card: dict) -> str:
    """The text that is embedded: reminderText (else text) plus attachedText, symbols mapped, self-references rewritten.
    No name, type or keyword prefix. In attachedText (the Equipment's text on its host) "I"/"me" is the equipped unit."""
    main = card.get("reminderText") or card.get("text") or ""
    att = card.get("attachedText") or ""
    t = _self_refs(_symbols(main), _SELF.get(card.get("type", ""), "this card"))
    if att:
        t = f"{t}\n{_self_refs(_symbols(att), 'the equipped unit')}" if t else _self_refs(_symbols(att), "the equipped unit")
    t = re.sub(r"[ \t]+", " ", t).strip()
    return t


def load_cards() -> dict:
    return json.loads(CARDS.read_text(encoding="utf-8"))


def texts_by_id(cards: dict) -> dict[str, str]:
    return {cid: normalise(cards[cid]) for cid in sorted(cards)}


def input_sha256(texts: dict[str, str]) -> str:
    return hashlib.sha256(json.dumps(sorted(texts.items()), ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()


def file_sha256(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# ------------------------------------------------------------------------------------------------------------------------------
# Model
# ------------------------------------------------------------------------------------------------------------------------------

class Embedder:
    def __init__(self, revision: str = REVISION):
        d = model_dir(revision)
        missing = [f for f in MODEL_FILES if not (d / f).exists()]
        if missing:
            raise SystemExit(f"model files missing in {d}: {missing}")
        self.sha = file_sha256(d / "model.safetensors")
        want = MODEL_SHA256.get(revision)
        if want and self.sha != want:
            raise SystemExit(f"model.safetensors sha256 {self.sha} != pinned {want}")
        os.environ["HF_HUB_OFFLINE"] = "1"
        os.environ["TRANSFORMERS_OFFLINE"] = "1"
        import torch
        from transformers import AutoModel, AutoTokenizer
        torch.set_num_threads(1)
        torch.use_deterministic_algorithms(True)
        self.torch = torch
        self.tok = AutoTokenizer.from_pretrained(str(d), local_files_only=True, trust_remote_code=False)
        self.model = AutoModel.from_pretrained(str(d), local_files_only=True, trust_remote_code=False, use_safetensors=True,
                                               dtype=torch.float32).eval()

    def __call__(self, texts: list[str]) -> np.ndarray:
        torch = self.torch
        out = np.zeros((len(texts), self.model.config.hidden_size), dtype=np.float64)
        with torch.inference_mode():
            for i, t in enumerate(texts):
                enc = self.tok(t, return_tensors="pt", truncation=True, max_length=512)
                h = self.model(**enc).last_hidden_state                       # (1, L, d)
                m = enc["attention_mask"].unsqueeze(-1).to(h.dtype)
                v = (h * m).sum(1) / m.sum(1)
                v = torch.nn.functional.normalize(v, p=2, dim=-1)
                out[i] = v[0].numpy().astype(np.float64)
        return out


# ------------------------------------------------------------------------------------------------------------------------------
# PCA / SVD
# ------------------------------------------------------------------------------------------------------------------------------

def fit_pca(X: np.ndarray, k: int) -> dict:
    """float64 SVD; component signs fixed so each component's largest-magnitude loading is positive; scale = std of comp 0."""
    X = np.asarray(X, dtype=np.float64)
    mean = X.mean(0)
    _, s, vt = np.linalg.svd(X - mean, full_matrices=False)
    comps = vt[:k].copy()
    for j in range(k):
        if comps[j, np.argmax(np.abs(comps[j]))] < 0:
            comps[j] = -comps[j]
    scores = (X - mean) @ comps.T
    scale = float(scores[:, 0].std())
    evr = (s ** 2) / (s ** 2).sum()
    return {"mean": mean, "components": comps, "scale": scale, "explained_variance_ratio": evr[:k]}


def apply_pca(X: np.ndarray, p: dict) -> np.ndarray:
    return np.round(((np.asarray(X, np.float64) - p["mean"]) @ np.asarray(p["components"]).T) / p["scale"], ROUND) + 0.0


def tfidf_matrix(texts: list[str]) -> np.ndarray:
    """TF-IDF (unigrams + bigrams, sublinear tf, smooth idf, l2 rows) without sklearn: trivially deterministic."""
    tok = [re.findall(r"[a-z0-9]+", t.lower()) for t in texts]
    grams = [w + [f"{a} {b}" for a, b in zip(w, w[1:])] for w in tok]
    vocab = sorted({g for gs in grams for g in gs})
    ix = {g: i for i, g in enumerate(vocab)}
    tf = np.zeros((len(texts), len(vocab)))
    for r, gs in enumerate(grams):
        for g in gs:
            tf[r, ix[g]] += 1
    df = (tf > 0).sum(0)
    idf = np.log((1 + len(texts)) / (1 + df)) + 1
    X = np.where(tf > 0, 1 + np.log(np.maximum(tf, 1)), 0) * idf
    n = np.linalg.norm(X, axis=1, keepdims=True)
    return X / np.where(n == 0, 1, n)


# ------------------------------------------------------------------------------------------------------------------------------
# Gate
# ------------------------------------------------------------------------------------------------------------------------------

def neighbours(V: np.ndarray, k: int = N_NEIGHBOURS) -> np.ndarray:
    """top-k cosine neighbours (excluding self), ties broken by index"""
    U = V / np.maximum(np.linalg.norm(V, axis=1, keepdims=True), 1e-12)
    S = U @ U.T
    np.fill_diagonal(S, -np.inf)
    return np.argsort(-S, axis=1, kind="stable")[:, :k]


def retention(A: np.ndarray, B: np.ndarray, k: int = N_NEIGHBOURS) -> float:
    na, nb = neighbours(A, k), neighbours(B, k)
    return float(np.mean([len(set(a) & set(b)) / k for a, b in zip(na, nb)]))


FX_VERBS = ["draw", "deal", "dealSplit", "kill", "banish", "recycle", "returnToHand", "recall", "ready", "exhaust", "stun", "buff",
            "mightUp", "mightDown", "keyword", "token", "channel", "points", "discard", "burn", "look", "move", "counter", "delay",
            "play", "xp", "add", "control", "fight", "prevent", "attach", "toHand"]


def verb_sets(ids: list[str]) -> list[frozenset]:
    fx = json.loads(FX_FILE.read_text())
    cols = [fx["names"].index(f"fx:{v}") for v in FX_VERBS]
    return [frozenset(v for v, c in zip(FX_VERBS, cols) if fx["rows"][i][c] != 0) for i in ids]


def mean_jaccard(nb: np.ndarray, sets: list[frozenset]) -> float:
    vals = []
    for i, row in enumerate(nb):
        if not sets[i]:
            continue
        vals.append(np.mean([len(sets[i] & sets[j]) / len(sets[i] | sets[j]) if sets[i] | sets[j] else 0.0 for j in row]))
    return float(np.mean(vals))


def static_v1(ids: list[str]) -> np.ndarray:
    s = json.loads(SCHEMA_V1.read_text())
    c = s["cards"]
    tab = np.fromfile(SCHEMA_V1.parent / c["tableFile"], dtype=np.float32).reshape(c["nRows"], c["staticDim"])
    pos = {cid: i + c["firstCardIdx"] for i, cid in enumerate(c["ids"])}
    return np.stack([tab[pos[i]] if i in pos else np.zeros(c["staticDim"], np.float32) for i in ids]).astype(np.float64)


def ridge_cv_r2(X: np.ndarray, Y: np.ndarray, folds: int = 5, alphas=(0.1, 1.0, 10.0, 100.0)) -> tuple[float, float]:
    """5-fold CV (fixed interleaved folds), ridge with the alpha chosen on the training folds by inner 5-fold CV.
    Returns (overall R^2 = 1 - SSE/SST over all text dims, mean per-dim R^2)."""
    n = len(X)
    fold = np.arange(n) % folds

    def fit(Xt, Yt, a):
        mx, my = Xt.mean(0), Yt.mean(0)
        A = Xt - mx
        W = np.linalg.solve(A.T @ A + a * np.eye(A.shape[1]), A.T @ (Yt - my))
        return lambda Z: (Z - mx) @ W + my

    def sse(Xt, Yt, Xv, Yv, a):
        return float(((fit(Xt, Yt, a)(Xv) - Yv) ** 2).sum())

    pred = np.zeros_like(Y)
    for f in range(folds):
        tr, te = fold != f, fold == f
        Xt, Yt = X[tr], Y[tr]
        inner = np.arange(len(Xt)) % folds
        best = min(alphas, key=lambda a: sum(sse(Xt[inner != g], Yt[inner != g], Xt[inner == g], Yt[inner == g], a) for g in range(folds)))
        pred[te] = fit(Xt, Yt, best)(X[te])
    res = ((pred - Y) ** 2).sum(0)
    tot = ((Y - Y.mean(0)) ** 2).sum(0)
    return float(1 - res.sum() / tot.sum()), float(np.mean(1 - res / tot))


PAIRS = [  # sentences that occur verbatim in data/cards.json: sim(a, b) should exceed sim(c, d)
    (("Deal 3 to a unit.", "Deal 2 to a unit."), ("Draw 1.", "Discard 1.")),
    (("Draw 1.", "Draw 2."), ("Draw 1.", "Deal 2 to a unit.")),
    (("Kill a unit at a battlefield.", "Deal 4 to a unit at a battlefield."), ("Kill a unit at a battlefield.", "Gain 1 XP.")),
    (("Look at the top 5 cards of your Main Deck.", "Look at the top 3 cards of your Main Deck."), ("Look at the top 5 cards of your Main Deck.", "Counter a spell.")),
    (("Ready a unit.", "Ready a friendly unit."), ("Ready a unit.", "Kill a gear.")),
]


def pair_tests(embed, cards: dict) -> list[tuple[str, float, float, bool]]:
    corpus = "\n".join((c.get("reminderText") or c.get("text") or "") for c in cards.values())
    out = []
    for (a, b), (c, d) in PAIRS:
        for s in (a, b, c, d):
            assert s in corpus, f"pair-test sentence not in cards.json: {s}"
        E = embed([_symbols(s) for s in (a, b, c, d)])
        s1, s2 = float(E[0] @ E[1]), float(E[2] @ E[3])
        out.append((f"sim({a!r}, {b!r}) > sim({c!r}, {d!r})", s1, s2, s1 > s2))
    return out


# ------------------------------------------------------------------------------------------------------------------------------
# Commands
# ------------------------------------------------------------------------------------------------------------------------------

def _pca_json(p: dict, meta: dict) -> str:
    body = {**meta, "dim": int(len(p["components"])), "scale": p["scale"], "explained_variance_ratio": [float(x) for x in p["explained_variance_ratio"]],
            "mean": [float(x) for x in p["mean"]], "components": [[float(x) for x in row] for row in p["components"]]}
    return json.dumps(body, separators=(",", ":")) + "\n"


def _emb_json(dim: int, vectors: dict[str, list[float]], none: list[str], meta: dict) -> str:
    rows = ",\n".join(f"  {json.dumps(k)}: {json.dumps(v)}" for k, v in sorted(vectors.items()))
    head = {"dim": dim, **meta, "none": sorted(none)}
    h = json.dumps(head, indent=0, separators=(",", ": "))[:-2]      # drop the closing "\n}"
    return f"{h},\n\"vectors\": {{\n{rows}\n}}\n}}\n"


def cmd_run(args) -> None:
    cards = load_cards()
    texts = texts_by_id(cards)
    ids = [i for i, t in texts.items() if t]
    none = [i for i, t in texts.items() if not t]
    T = [texts[i] for i in ids]
    print(f"{len(texts)} cards, {len(ids)} with text, {len(none)} without", flush=True)

    emb = Embedder()
    print(f"model {MODEL}@{REVISION} safetensors sha256 {emb.sha}", flush=True)
    E = emb(T)
    print(f"embedded {E.shape}", flush=True)

    # baseline
    B = tfidf_matrix(T)
    sets = verb_sets(ids)
    print("\n== Gate (2): mean Jaccard of fx verb sets, card vs its 5 text neighbours (cards with >= 1 verb)")
    jac = {"model 384-d": mean_jaccard(neighbours(E), sets), "tfidf raw": mean_jaccard(neighbours(B), sets)}
    pcas, svds = {}, {}
    for k in (32, 16):
        pcas[k] = fit_pca(E, k)
        svds[k] = fit_pca(B, k)
        jac[f"model pca-{k}"] = mean_jaccard(neighbours(apply_pca(E, pcas[k])), sets)
        jac[f"tfidf svd-{k}"] = mean_jaccard(neighbours(apply_pca(B, svds[k])), sets)
    rng = np.random.default_rng(0)
    rnd_nb = np.stack([rng.choice(np.delete(np.arange(len(ids)), i), N_NEIGHBOURS, replace=False) for i in range(len(ids))])
    jac["random neighbours"] = mean_jaccard(rnd_nb, sets)
    for k, v in jac.items():
        print(f"  {k:20s} {v:.4f}")

    print("\n== Gate (3): neighbour retention (top-5 overlap) and ridge R^2 from [v1 static + fx] to the text dims")
    ret = {k: retention(E, apply_pca(E, pcas[k])) for k in (32, 16)}
    ret10 = {k: retention(E, apply_pca(E, pcas[k]), 10) for k in (32, 16)}
    for k in (32, 16):
        print(f"  retention 384 -> {k}: top-5 {ret[k]:.3f}, top-10 {ret10[k]:.3f}; explained variance {pcas[k]['explained_variance_ratio'].sum():.3f}")
    fx = json.loads(FX_FILE.read_text())
    X = np.concatenate([static_v1(ids), np.array([fx["rows"][i] for i in ids], np.float64)], axis=1)
    dims = 16 if ret[16] >= 0.6 else 32
    model_wins = jac[f"model pca-{dims}"] > jac[f"tfidf svd-{dims}"]
    if args.source == "model":
        model_wins = True
    elif args.source == "tfidf":
        model_wins = False
    r2 = {f"model pca-{k}": ridge_cv_r2(X, apply_pca(E, pcas[k])) for k in (32, 16)}
    r2.update({f"tfidf svd-{k}": ridge_cv_r2(X, apply_pca(B, svds[k])) for k in (32, 16)})
    for k, (a, b) in r2.items():
        print(f"  ridge CV R^2 {k:14s} overall {a:.3f}, mean per dim {b:.3f}{'  (> 0.8: text adds little)' if a > 0.8 else ''}")

    print("\n== Gate (1): pair tests (card sentences)")
    for name, s1, s2, ok in pair_tests(emb, cards):
        print(f"  {'PASS' if ok else 'FAIL'} {s1:.3f} vs {s2:.3f}  {name}")
    V = apply_pca(E, pcas[dims])
    nb = neighbours(V)
    probes = [i for n, i in enumerate(ids) if n % 37 == 0][:30]
    print(f"\n== Gate (1): top-5 neighbours of {len(probes)} probe cards (pca-{dims}; fx verb sets in brackets)")
    pos = {i: n for n, i in enumerate(ids)}
    for p in probes:
        n = pos[p]
        print(f"  {cards[p]['name']} [{','.join(sorted(sets[n]))}]: {T[n][:90]!r}")
        for j in nb[n]:
            print(f"      - {cards[ids[j]]['name']} [{','.join(sorted(sets[j]))}]: {T[j][:80]!r}")

    src = "model" if model_wins else "tfidf"
    print(f"\n== Decision: dims {dims}; vectors from {src} (model pca-{dims} {jac[f'model pca-{dims}']:.4f} vs tfidf svd-{dims} {jac[f'tfidf svd-{dims}']:.4f})")
    if not args.write:
        return
    p = pcas[dims] if model_wins else svds[dims]
    V = apply_pca(E if model_wins else B, p)
    in_sha = input_sha256({i: texts[i] for i in ids})
    meta = {"model": MODEL if model_wins else "tfidf-svd", "revision": REVISION if model_wins else None,
            "model_sha256": emb.sha if model_wins else None, "preprocessing": PREPROCESSING, "input_sha256": in_sha}
    pca_text = _pca_json(p, {"method": "pca" if model_wins else "tfidf-svd", **meta, "fitted_on": len(ids)})
    OUT_PCA.write_text(pca_text)
    vectors = {i: [float(x) for x in V[n]] for n, i in enumerate(ids)}
    OUT_EMB.write_text(_emb_json(dims, vectors, none, {**meta, "pca_sha256": hashlib.sha256(pca_text.encode()).hexdigest()}))
    print(f"wrote {OUT_EMB.relative_to(ROOT)} (sha256 {file_sha256(OUT_EMB)}) and {OUT_PCA.relative_to(ROOT)} (sha256 {file_sha256(OUT_PCA)})")


def cmd_update(args) -> None:
    """Embed only cards without a vector, with the pinned model and the frozen PCA; existing vectors never change."""
    cur = json.loads(OUT_EMB.read_text())
    pca = json.loads(OUT_PCA.read_text())
    if cur["model"] != MODEL or cur["revision"] != REVISION:
        raise SystemExit(f"update needs the pinned model; the committed vectors come from {cur['model']}")
    if hashlib.sha256(OUT_PCA.read_bytes()).hexdigest() != cur["pca_sha256"]:
        raise SystemExit("card-text-pca.json does not match pca_sha256")
    p = {"mean": np.array(pca["mean"]), "components": np.array(pca["components"]), "scale": pca["scale"]}
    cards = load_cards()
    texts = texts_by_id(cards)
    new = [i for i, t in texts.items() if t and i not in cur["vectors"]]
    new_none = [i for i, t in texts.items() if not t and i not in cur["none"] and i not in cur["vectors"]]
    emb = Embedder()
    check = sorted(cur["vectors"])[:: max(1, len(cur["vectors"]) // 20)][:20]
    old = apply_pca(emb([texts[i] for i in check]), p)
    drift = float(np.max(np.abs(old - np.array([cur["vectors"][i] for i in check]))))
    print(f"re-embedded {len(check)} stored cards: max diff {drift:.2e} (tolerance {DRIFT_TOL:.0e})")
    if drift > DRIFT_TOL:
        raise SystemExit("library drift: refusing to add vectors")
    if not new and not new_none:
        print("no new cards")
        return
    V = apply_pca(emb([texts[i] for i in new]), p) if new else np.zeros((0, cur["dim"]))
    vectors = {**cur["vectors"], **{i: [float(x) for x in V[n]] for n, i in enumerate(new)}}
    all_ids = sorted(vectors)
    meta = {k: cur[k] for k in ("model", "revision", "model_sha256", "preprocessing")}
    meta["input_sha256"] = input_sha256({i: texts[i] for i in all_ids})
    meta["pca_sha256"] = cur["pca_sha256"]
    OUT_EMB.write_text(_emb_json(cur["dim"], vectors, cur["none"] + new_none, meta))
    print(f"added {len(new)} vectors and {len(new_none)} empty-text cards; sha256 {file_sha256(OUT_EMB)}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("--write", action="store_true", help="write data/card-text-embeddings.json and data/card-text-pca.json")
    r.add_argument("--source", choices=("auto", "model", "tfidf"), default="auto", help="auto: the gate decides (default)")
    sub.add_parser("update")
    args = ap.parse_args()
    {"run": cmd_run, "update": cmd_update}[args.cmd](args)


if __name__ == "__main__":
    sys.exit(main())
