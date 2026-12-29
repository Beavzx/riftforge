"""Load config/*.yaml, apply defaults, resolve `auto` values, write runs/<name>/resolved.json (read by Node)."""
from __future__ import annotations

import copy
import json
import math
import os
import re
from pathlib import Path

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]

DEFAULTS: dict = {
    "run": {"name": "home-1", "seed": 1, "runsDir": "runs"},
    "decks": {"mode": "pool", "pool": ["01-azir.json", "02-vex.json"], "allowMirror": True, "me": None, "opponents": []},
    "caps": {"maxTurns": 60, "maxTurnsAnneal": None, "timeoutShaping": 0.2, "maxActions": 1500, "maxMainPerTurn": 40},
    "selfplay": {"workers": "auto", "reserveThreads": 2, "concurrentGames": 4, "gamesPerShard": 4, "statsEverySec": 10,
                 # fixed opponents mixed into self-play; weights None = pure self-play (see opponent_weights)
                 "opponents": {"weights": None, "searchAiOptions": {}, "bestFull": False, "bestValueTargets": False},
                 # recordAux: version-2 shards with a per-record trailer (gameId, ply, oppKind, flags, auxiliary value
                 # labels; src/ai/selfplay/shards.ts, epyc-3 spec 5.1). Off = version-1 shards, byte-identical to before
                 # recordHidden (needs recordAux): trailer version 2 also carries the opponent's hidden hand / facedown
                 # cards (src/ai/selfplay/hidden-labels.ts), a training target for the hidden-card head only, never an input
                 "recordAux": False, "recordHidden": False},
    "search": {"algorithm": "gumbel", "fullSims": 64, "fastSims": 16, "fullProb": 0.25, "fastNoise": True, "maxConsidered": 16, "cVisit": 50,
               "cScale": 1.0, "cPuct": 1.5, "dirichletAlpha": 0.3, "dirichletFrac": 0.25, "temperatureMoves": 12, "forcedStepCap": 64,
               # edgeKeys: how the tree below the root keys options and nodes (src/ai/selfplay/edge-keys.ts). "object" = the
               # search before 2026-11-30; "card" = hidden/new objects keyed by card, one node per decision behind an edge,
               # unpriced options get the net's priors. Opt-in, untested in training; evalSearch inherits it unless set there
               # edgePriorFill (card keys only): price unseen options below the root with one net evaluation; False = flat
               # default prior as with "object"
               # obsKeys: key the tree below the root by the root actor's information state (src/ai/selfplay/obs-keys.ts),
               # so a decision after a look / reveal / draw can depend on what was seen. Opt-in (2026-12-01); takes
               # precedence over edgeKeys; evalSearch inherits it unless set there
               # hidDeal: weighted deal λ in [0, 1] (src/ai/selfplay/hid-deal.ts, src/ai/determinize.ts): determinisations
               # deal the opponent's hidden hand / facedown cards weighted by the hidden-card head's predictions on the
               # root observation (one server request per search), blended with plain odds. Needs a model with the head
               # (model.hid) trained (train.hidWeight > 0); without it the deal is uniform. 0 = off (2026-12-02);
               # evalSearch inherits it unless set there
               "edgeKeys": "object", "edgePriorFill": True, "obsKeys": False, "hidDeal": 0.0},
    "evalSearch": {"fullSims": 64},
    # move filters (docs/ai/selfplay-action-filters.md): on by default since 2026-11-29; a run that wants the raw
    # option list sets them false
    # autoPassOwnChain stays off: the 2026-11-29 review found a real response in 35% of own-chain windows (stacking a
    # reaction on your own spell can be correct), and 65% of them become forced anyway once runes are hidden
    # legendPayment (default off): the net's seats choose "auto-pay" or "pay using an Add source" (Mordekaiser's legend)
    # when that recycles fewer runes than auto-pay (audit 2026-11-30 finding 1); bots still auto-pay.
    # autoAcceptFree / hideIdleAdds / dedupOptions (2026-11-30 audit): built, off until a restart turns them on
    # equipGuard (audit behaviour#3, Azir's rune-recycling Equips): built, off until a paired A/B says otherwise
    "env": {"kind": "factored", "hideRuneActions": True, "autoPassOwnChain": False, "legendPayment": False,
            "autoAcceptFree": False, "hideIdleAdds": False, "dedupOptions": False, "equipGuard": False},
    "target": {"pointsShaping": 0.0},
    "inference": {"backend": "torch", "host": "127.0.0.1", "basePort": 47000, "gpus": [0], "serversPerGpu": 1, "maxBatch": 256, "batchTimeoutMs": 2.0,
                  "dtype": "bf16", "reloadEverySec": 20, "memoryFraction": 0.3,
                  # loadBest: false = the servers never load best.pt (slot 1), which gives back one model's GPU memory
                  # per server (python/riftzero/torch_backend.py). Refused while anything plays `best` (resolve())
                  "allowCpu": False, "maxServerRestarts": 5, "loadBest": True},
    # epyc-3 (WP3, docs/ai/epyc-3-spec.md §5.1, §5.3): aux = auxiliary value outputs of a freshly built net (a surgered
    # or resumed net keeps its checkpoint's model_cfg); cardIdDropout = training-mode card-identity dropout (a model
    # attribute, not in model_cfg, so a restart can turn it on for a resumed run; the trainer sets it)
    # hid = hidden-card outputs per entity token of a freshly built net (epyc-3: 2; a training target; used in search only
    # through search.hidDeal, off by default; surgery.py --hid builds it into a surgered net)
    "model": {"size": "small", "aux": 0, "hid": 0, "cardIdDropout": 0.0},
    "train": {"gpu": 0, "batchSize": 256, "lr": 3e-4, "warmupSteps": 500, "schedule": "cosine", "totalSteps": 200000,
              "minLrFrac": 0.1, "weightDecay": 1e-4, "valueWeight": 1.0, "gradClip": 1.0, "minPositions": 20000,
              "replayPositions": 400000, "maxSampleReuse": 4.0, "ckptEverySteps": 1000, "keepCheckpoints": 20,
              "logEverySteps": 50, "ampDtype": "bf16", "compile": False, "keepShardFiles": 2000, "holdoutEvery": 50, "holdoutKeep": 4096, "holdoutFreeze": False, "holdoutAfterPositions": 0, "valueTargetQ": 0.0,
              "allowCpu": False, "maxBadSteps": 10,
              # weight averaging (pipeline audit 2026-11-30, finding 3): publish an exponential moving average of the
              # weights instead of the last raw step; the optimizer keeps training the raw weights. 0 = off. Suggested
              # when on: 0.999 (~1,000-step horizon; averaging the last 4-8 epyc-2 checkpoints, 1,000-2,000 steps,
              # recovered 2.1-2.5% of held-out value error). Turning it on when resuming starts the average from the
              # current weights. Checkpoint keys: "model" = the average (served), "model_raw" = trained, "ema" = counters
              "emaDecay": 0.0,
              # prequential check: score a random freshCheckFrac (<= freshCheckMaxPerRefresh per 10 s refresh) of each
              # batch of new positions with the published net before it trains on them; logged at each checkpoint as
              # fresh_* in metrics.jsonl (policy targets are current, unlike the frozen held-out set's). Off by default
              "freshCheck": False, "freshCheckFrac": 0.25, "freshCheckMaxPerRefresh": 512,
              # freshBias (needs freshCheck; off): the same check also logs the value's mean signed error (value minus
              # result, from the side to act) on self-play rows, overall and by game stage: fresh_v_bias, fresh_v_bias_t0_4,
              # ... and fresh_sp_n. The reading train.valueSelfPlayOnly is judged by (review 2026-12-21, step R2)
              "freshBias": False,
              # epyc-3 trainer options (WP5, docs/ai/epyc-3-spec.md §5.2-5.4). Every default reproduces the trainer
              # without them (one optimizer group, same loss, same checkpoint keys and metrics).
              # valueLrMult / auxLrMult != 1: the value / aux head gets its own AdamW group at lr x mult (decoupled heads)
              # valueSampleFrac < 1: the value (and aux) loss on a seeded random part of each batch, / the full batch size
              # auxWeight x auxWeights {fdiff, pts2, pts4, turnsLeft, or one side e.g. pts2_me}: MSE of the aux head on
              # rows with valid aux labels (shard v2); auxUseBackfilled false drops tools/backfill-aux.py labels
              # bfSwapProb: swap the two battlefield slots of a sample with this probability (train.BfSwap)
              # perPositionCap > 0: while the window fills, a position is sampled at most this many times (3 in epyc-3)
              # hidWeight > 0: per-copy BCE of the hidden-card head (model.hid) against the opponent's true hidden cards
              # (selfplay.recordHidden shards); a staged switch, 0 at the epyc-3 launch
              "valueLrMult": 1.0, "auxLrMult": 1.0, "valueSampleFrac": 1.0, "auxWeight": 0.0, "auxWeights": {},
              "auxUseBackfilled": True, "bfSwapProb": 0.0, "perPositionCap": 0, "hidWeight": 0.0, "policyLossValidRows": False,
              # valueSelfPlayOnly (review 2026-12-21, step R2; off): rows of games against a fixed opponent (shard v2
              # flag FLAG_FIXED_OPP) are left out of the value loss and stay in the policy loss. Those games are
              # recorded from the net's seat only and mostly won. Needs selfplay.recordAux (the flag is in the trailer)
              "valueSelfPlayOnly": False},
    "eval": {"everyCheckpoints": 5, "gamesPerOpponent": 20, "opponents": ["best", "searchai", "bot"], "concurrentGames": 4, "dealSeed": None,
             "gating": {"enabled": False, "threshold": 0.55}, "searchAi": {},
             # rngPerGame: each eval game gets its own search rng (results independent of sharding); off = shared rng
             "rngPerGame": False,
             # anchor (epyc-3): a frozen checkpoint the launcher copies once to ckpt/anchor.pt, served as slot 3 and played
             # by the eval opponent `epyc2` (alias `anchor`). Required when either name is in eval.opponents
             "anchor": None,
             # atStart (epyc-3): also evaluate the run's first checkpoint (step 0, the initFrom weights) once, as the
             # launch check (vs the anchor it is a mirror match) and the "before" reading; off = first eval after `every`
             "atStart": False,
             # panel (2026-12-21): a rotating schedule over a deck pool, and a second frozen net to play it against.
             #   {net: <checkpoint>, decks: {pool: [...]}, opponents: [...]}
             # net: copied once to ckpt/panel.pt, served as slot 4, played by the eval opponent `panel` (never a
             #   training opponent: self-play only asks for slots 0 and 1). Required when `panel` is in eval.opponents
             # decks: the panel's decks (default: the training decks, decks.pool)
             # opponents: the eval opponents that play the panel's deals (default [panel]); the others keep eval.decks
             #   and eval.dealSeed. Each eval plays the next slice of an endless list in which every cycle holds every
             #   pairing of the decks once (src/ai/selfplay/decks.ts panelDeals). None = off: evals exactly as before
             "panel": None},
    # encoder schema version (epyc-3 spec §3.1): the launcher sets RIFTFORGE_SCHEMA for every child from it. 1 = the
    # schema epyc-1/epyc-2 use; 2 = additive v2 (new columns appended). A run must keep its schema for its whole life
    "encoder": {"schema": 1},
    # behaviour: workers append per-game behaviour counts to workers/wNNN-behaviour.jsonl (src/ai/selfplay/telemetry.ts)
    "telemetry": {"behaviour": False},
    # botRollbackFix: an engine bot's rolled-back action is reported to the bot instead of masking an arbitrary option
    # tsLoader: how the launcher's Node children (workers, evals, schema export) load the TypeScript sources.
    #   "tsx" (default): node --import tsx. "fast": node --import tools/ts-fast.mjs, the same esbuild transform without
    #   tsx's keepNames wrapper around every function (about 7% of a worker's CPU time, docs/perf-2026-12.md); the
    #   games are identical (tests/ai/selfplay/ts-fast.test.ts). Needs Node 22.15 or newer.
    "harness": {"botRollbackFix": False, "tsLoader": "tsx"},
}


def deep_merge(base: dict, over: dict) -> dict:
    out = copy.deepcopy(base)
    for k, v in (over or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = deep_merge(out[k], v)
        else:
            out[k] = v
    return out


def load_config(path: str | Path, overrides: dict | None = None) -> dict:
    with open(path, "r", encoding="utf-8") as f:
        user = yaml.safe_load(f) or {}
    cfg = deep_merge(DEFAULTS, user)
    if overrides:
        cfg = deep_merge(cfg, overrides)
    return cfg


def resolve_deck(p: str) -> str:
    """Deck file: absolute, relative to repo root, or a bare name in data/meta-decks/."""
    cands = [Path(p), REPO_ROOT / p, REPO_ROOT / "data" / "meta-decks" / p]
    for c in cands:
        if c.is_file():
            return str(c.resolve())
    raise FileNotFoundError(f"deck not found: {p} (looked in repo root and data/meta-decks/)")


OPPONENT_KINDS = ("self", "best", "bot", "searchai")
EDGE_KEYS = ("object", "card")   # search.edgeKeys (src/ai/selfplay/config.ts SearchConfig.edgeKeys)


def opponent_weights(w: dict | None) -> dict:
    """selfplay.opponents.weights → normalised {self, best, bot, searchai}. None / {} = pure self-play. A missing `self`
    takes what the others leave of 1.0 (so `{bot: 0.1}` = 90% self-play, 10% vs the rules bot); missing others are 0.
    Same rules as src/ai/selfplay/config.ts opponentWeights."""
    w = dict(w or {})
    for k, v in w.items():
        if k not in OPPONENT_KINDS:
            raise ValueError(f"selfplay.opponents.weights: unknown opponent {k!r} (use {', '.join(OPPONENT_KINDS)})")
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or v < 0:
            raise ValueError(f"selfplay.opponents.weights.{k} must be a number >= 0 (got {v!r})")
    out = {k: float(w.get(k, 0.0)) for k in OPPONENT_KINDS}
    if not w:
        out["self"] = 1.0
    elif "self" not in w:
        others = out["best"] + out["bot"] + out["searchai"]
        if others > 1 + 1e-9:
            raise ValueError(f"selfplay.opponents.weights: best + bot + searchai = {others:g} > 1 with no 'self' weight given")
        out["self"] = max(0.0, 1.0 - others)
    total = sum(out.values())
    if total <= 0:
        raise ValueError("selfplay.opponents.weights: all weights are 0")
    return {k: v / total for k, v in out.items()}


ANCHOR_OPPONENTS = ("epyc2", "anchor")
PANEL_OPPONENT = "panel"   # the second frozen net (eval.panel.net, ckpt/panel.pt, slot 4)


def is_eval_opponent(name: str) -> bool:
    """Names tools/train-eval.ts plays (same list as its isEvalOpponent): best, searchai, bot, searchai:strong,
    searchai:<m>x (m > 0), epyc2 / anchor (the frozen slot-3 net), panel (the frozen slot-4 net), and the
    side-experiment names raw and net:<sims>."""
    if name in ("best", "searchai", "bot", "searchai:strong", "raw", PANEL_OPPONENT, *ANCHOR_OPPONENTS) or re.fullmatch(r"net:\d+", name):
        return True
    m = re.fullmatch(r"searchai:(\d+(?:\.\d+)?)x", name)
    return bool(m) and float(m.group(1)) > 0


def panel_opponents(ev: dict) -> list[str]:
    """The eval opponents that play the panel's rotating deals, in eval.opponents order: eval.panel.opponents (default
    [panel]), and `panel` itself whenever it is an opponent. [] without eval.panel."""
    pn = ev.get("panel")
    if not pn:
        return []
    listed = [str(o) for o in (pn.get("opponents") if pn.get("opponents") is not None else [PANEL_OPPONENT])]
    return [o for o in (str(x) for x in ev.get("opponents") or []) if o in listed or o == PANEL_OPPONENT]


def check_eval_opponents(ev: dict) -> None:
    """eval.opponents: every name known, eval.anchor set when the anchor plays, eval.panel.net when `panel` does, and
    eval.panel well formed. Raises ValueError."""
    names = [str(o) for o in ev.get("opponents") or []]
    bad = [n for n in names if not is_eval_opponent(n)]
    if bad:
        raise ValueError(f"eval.opponents: unknown opponent(s) {', '.join(bad)} (use best, searchai, bot, searchai:strong, "
                         f"searchai:<m>x, epyc2 / anchor, panel, raw, net:<sims>)")
    if any(n in ANCHOR_OPPONENTS for n in names) and not ev.get("anchor"):
        raise ValueError("eval.opponents has the anchor (epyc2 / anchor) but eval.anchor is not set: point it at the frozen "
                         "checkpoint (epyc-3: the surgered runs/epyc-3/init/epyc2-final-v2.pt)")
    pn = ev.get("panel")
    if pn is not None and not isinstance(pn, dict):
        raise ValueError(f"eval.panel must be a mapping {{net, decks, opponents}} (got {pn!r})")
    if PANEL_OPPONENT in names and not (pn or {}).get("net"):
        raise ValueError("eval.opponents has `panel` but eval.panel.net is not set: point it at the frozen checkpoint the "
                         "panel is played against")
    if pn:
        unknown = set(pn) - {"net", "decks", "opponents"}
        if unknown:
            raise ValueError(f"eval.panel: unknown key(s) {', '.join(sorted(unknown))} (use net, decks, opponents)")
        listed = pn.get("opponents")
        if listed is not None and (not isinstance(listed, list) or not all(isinstance(o, str) for o in listed)):
            raise ValueError(f"eval.panel.opponents must be a list of eval opponent names (got {listed!r})")
        missing = [o for o in (listed or []) if o not in names]
        if missing:
            raise ValueError(f"eval.panel.opponents: {', '.join(missing)} not in eval.opponents")


TS_LOADERS = ("tsx", "fast")


def ts_loader(cfg: dict) -> str:
    """harness.tsLoader ("tsx" or "fast"; absent = "tsx"): see DEFAULTS."""
    v = (cfg.get("harness") or {}).get("tsLoader", "tsx")
    if v not in TS_LOADERS:
        raise ValueError(f"harness.tsLoader must be one of {', '.join(TS_LOADERS)} (got {v!r})")
    return v


def encoder_schema(cfg: dict) -> int:
    """encoder.schema (1, 2 or 3; absent = 1). 3 is the schema-v3 prototype (docs/ai/schema-v3-spec.md): no run
    config uses it."""
    v = (cfg.get("encoder") or {}).get("schema", 1)
    if isinstance(v, bool) or v not in (1, 2, 3):
        raise ValueError(f"encoder.schema must be 1, 2 or 3 (got {v!r})")
    return int(v)


def threads() -> int:
    return os.cpu_count() or 4


def run_dir(cfg: dict) -> Path:
    d = Path(cfg["run"]["runsDir"])
    if not d.is_absolute():
        d = REPO_ROOT / d
    return (d / cfg["run"]["name"]).resolve()


def resolve(cfg: dict) -> dict:
    """The JSON the Node side reads (src/ai/selfplay/config.ts ResolvedConfig)."""
    sp, inf = cfg["selfplay"], cfg["inference"]
    check_eval_opponents(cfg["eval"])
    # selfplay.evalCache N (default absent / 0 = off, 2026-12-23): each worker remembers its last N network answers and
    # does not ask again for a repeated request (src/ai/selfplay/evaluator.ts CachingEvaluator)
    ec = sp.get("evalCache", 0)
    if isinstance(ec, bool) or not isinstance(ec, int) or ec < 0:
        raise ValueError(f"selfplay.evalCache must be a whole number >= 0 (got {ec!r})")
    if sp.get("recordHidden") and not sp.get("recordAux"):
        raise ValueError("selfplay.recordHidden needs selfplay.recordAux (the labels live in the shard v2 trailer)")
    schema = encoder_schema(cfg)
    opp = sp.get("opponents") or {}
    n_servers = max(1, len(inf["gpus"] or [0])) * max(1, int(inf.get("serversPerGpu", 1))) if inf["backend"] != "mock" else 1
    workers = sp["workers"]
    if workers == "auto":
        workers = max(1, threads() - int(sp["reserveThreads"]))
    decks = cfg["decks"]
    rd = run_dir(cfg)
    search = dict(cfg["search"])
    eval_search = {**search, "fullProb": 1.0, **cfg.get("evalSearch", {})}
    eval_search["fastSims"] = eval_search["fullSims"]
    for name, sc in (("search", search), ("evalSearch", eval_search)):
        if sc.get("edgeKeys", "object") not in EDGE_KEYS:
            raise ValueError(f"{name}.edgeKeys must be one of {', '.join(EDGE_KEYS)} (got {sc.get('edgeKeys')!r})")
        if not isinstance(sc.get("edgePriorFill", True), bool):
            raise ValueError(f"{name}.edgePriorFill must be true or false (got {sc.get('edgePriorFill')!r})")
        # knownCards (default absent = off): determinisations keep the cards the deciding player knows (seen-card
        # memory, src/engine/known.ts; recorded in schema-v2 games). Absent from resolved.json unless set
        if not isinstance(sc.get("knownCards", False), bool):
            raise ValueError(f"{name}.knownCards must be true or false (got {sc.get('knownCards')!r})")
        # qRescale (default absent = off, 2026-12-17): min-max rescale the root's completed Q before sigma (mctx
        # rescale_values); use with cScale 0.1. src/ai/selfplay/config.ts SearchConfig.qRescale
        if not isinstance(sc.get("qRescale", False), bool):
            raise ValueError(f"{name}.qRescale must be true or false (got {sc.get('qRescale')!r})")
        # sameWorlds, spendBudget, qShrink (default absent = off, 2026-12-23; Gumbel root only): the candidates of a halving
        # phase share their dealt worlds; the last phase runs the simulations the rounding left over; an option's Q counts
        # as its visits plus qShrink visits at the root's mixed value. src/ai/selfplay/config.ts SearchConfig,
        # docs/ai/search-targets-2026-12.md. Absent from resolved.json unless set
        for key in ("sameWorlds", "spendBudget"):
            if not isinstance(sc.get(key, False), bool):
                raise ValueError(f"{name}.{key} must be true or false (got {sc.get(key)!r})")
        qs = sc.get("qShrink", 0.0)
        if isinstance(qs, bool) or not isinstance(qs, (int, float)) or not math.isfinite(qs) or qs < 0:
            raise ValueError(f"{name}.qShrink must be a number >= 0 (got {qs!r})")
        if not isinstance(sc.get("obsKeys", False), bool):
            raise ValueError(f"{name}.obsKeys must be true or false (got {sc.get('obsKeys')!r})")
        hd = sc.get("hidDeal", 0.0)
        if isinstance(hd, bool) or not isinstance(hd, (int, float)) or not math.isfinite(hd) or not 0 <= hd <= 1:
            raise ValueError(f"{name}.hidDeal must be a number in [0, 1] (got {hd!r})")
        if "hidDeal" in sc:
            sc["hidDeal"] = float(hd)
    if opp.get("bestValueTargets") and not (cfg.get("train") or {}).get("policyLossValidRows"):
        # value-only rows have an all-zero policy target: averaged over the whole batch they would shrink the policy loss
        raise ValueError("selfplay.opponents.bestValueTargets needs train.policyLossValidRows: true")
    lb = inf.get("loadBest", True)
    if not isinstance(lb, bool):
        raise ValueError(f"inference.loadBest must be true or false (got {lb!r})")
    if lb is False:   # the servers will answer slot 1 with an error: nothing in the run may ask for it
        if opponent_weights(opp.get("weights"))["best"] > 0:
            raise ValueError("inference.loadBest: false, but selfplay.opponents.weights gives `best` training games")
        if "best" in [str(o) for o in cfg["eval"]["opponents"] or []]:
            raise ValueError("inference.loadBest: false, but eval.opponents has `best`")
    # inference.route (default absent = "worker": each worker uses one server, as before; 2026-12-23): "length" = each
    # worker connects to every server and sends a request to the server of its length band, so a batch pads little
    # (src/ai/selfplay/client.ts LengthRouter). inference.routeBands: fixed thresholds on the entity count, one fewer
    # than servers, rising; absent = each worker's own running quantiles. Absent from resolved.json unless "length"
    route = inf.get("route", "worker")
    if route not in ("worker", "length"):
        raise ValueError(f"inference.route must be worker or length (got {route!r})")
    bands = inf.get("routeBands")
    if bands is not None:
        if route != "length":
            raise ValueError("inference.routeBands needs inference.route: length")
        if (not isinstance(bands, list) or len(bands) != n_servers - 1
                or any(isinstance(b, bool) or not isinstance(b, int) or b < 1 for b in bands)
                or any(b2 <= b1 for b1, b2 in zip(bands, bands[1:]))):
            raise ValueError(f"inference.routeBands must be {n_servers - 1} rising whole numbers, one fewer than the "
                             f"{n_servers} inference server(s) (got {bands!r})")
    # inference.routeHoldSec (default absent = 600, the Node side's ROUTE_HOLD_SEC): a routed worker keeps to its own
    # server this long after it starts (after a restart every game starts at once and the lengths move together)
    hold = inf.get("routeHoldSec")
    if hold is not None and (route != "length" or isinstance(hold, bool) or not isinstance(hold, (int, float)) or hold < 0):
        raise ValueError(f"inference.routeHoldSec must be a number >= 0 and needs inference.route: length (got {hold!r})")
    # inference.lengthSplit N (default absent / 1 = off): the server sorts each batch by length and runs it as up to N
    # forward passes of similar length (python/riftzero/infer_server.py); read by the server from config.json
    ls = inf.get("lengthSplit", 1)
    if isinstance(ls, bool) or not isinstance(ls, int) or not 1 <= ls <= 16:
        raise ValueError(f"inference.lengthSplit must be a whole number from 1 to 16 (got {ls!r})")
    lsm = inf.get("lengthSplitMin", 24)
    if isinstance(lsm, bool) or not isinstance(lsm, int) or lsm < 1:
        raise ValueError(f"inference.lengthSplitMin must be a whole number >= 1 (got {lsm!r})")
    # inference.dtype: bf16 | fp16 | fp32 (autocast, as before) | fp16w (fp16 weights without autocast, torch's fused
    # encoder path; python/riftzero/torch_backend.py). inference.compile (default absent / false): torch.compile
    if inf.get("dtype", "bf16") not in ("bf16", "fp16", "fp32", "fp16w"):
        raise ValueError(f"inference.dtype must be bf16, fp16, fp32 or fp16w (got {inf.get('dtype')!r})")
    ce = inf.get("fp16CheckEvery", 1000)
    if isinstance(ce, bool) or not isinstance(ce, int) or ce < 0:
        raise ValueError(f"inference.fp16CheckEvery must be a whole number >= 0 (got {ce!r})")
    if not isinstance(inf.get("compile", False), bool):
        raise ValueError(f"inference.compile must be true or false (got {inf.get('compile')!r})")
    if not isinstance(inf.get("cpuAutocast", False), bool):
        raise ValueError(f"inference.cpuAutocast must be true or false (got {inf.get('cpuAutocast')!r})")
    # eval.servers N (default absent = all): a sharded eval's processes use only the first N inference servers
    # (tools/train-eval.ts evalPorts); the games are the same
    eval_servers = cfg["eval"].get("servers")
    if eval_servers is not None and (isinstance(eval_servers, bool) or not isinstance(eval_servers, int) or not 1 <= eval_servers <= n_servers):
        raise ValueError(f"eval.servers must be a whole number from 1 to the {n_servers} inference server(s) (got {eval_servers!r})")
    def resolve_decks(d: dict, weights: bool = False) -> dict:
        out = {
            "mode": d["mode"], "allowMirror": bool(d.get("allowMirror", True)),
            "pool": [resolve_deck(p) for p in d.get("pool") or []],
            "me": resolve_deck(d["me"]) if d.get("me") else None,
            "opponents": [resolve_deck(p) for p in d.get("opponents") or []],
        }
        # decks.weights (2026-12-17): self-play practice weights by deck name (file name without .json), first draw
        # only (src/ai/selfplay/decks.ts DeckPicker). Never passed to eval decks; written only when set
        w = d.get("weights") or {}
        if weights and w:
            names = {Path(p).stem for p in out["pool"]}
            for k, v in w.items():
                if k not in names:
                    raise ValueError(f"decks.weights: {k!r} is not in decks.pool")
                if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or v <= 0:
                    raise ValueError(f"decks.weights.{k} must be a positive number (got {v!r})")
            out["weights"] = {str(k): float(v) for k, v in w.items()}
        return out
    return {
        "runName": cfg["run"]["name"], "runDir": str(rd), "repoRoot": str(REPO_ROOT), "seed": int(cfg["run"]["seed"]),
        "decks": resolve_decks(decks, weights=True),
        "caps": cfg["caps"], "search": search, "evalSearch": eval_search,
        "workers": {"count": int(workers), "concurrentGames": int(sp["concurrentGames"]), "gamesPerShard": int(sp["gamesPerShard"]),
                    "statsEverySec": int(sp["statsEverySec"])},
        "servers": {"host": inf["host"], "ports": [int(inf["basePort"]) + i for i in range(n_servers)],
                    **({"route": "length", **({"routeBands": [int(b) for b in bands]} if bands is not None else {}),
                        **({"routeHoldSec": float(hold)} if hold is not None else {})}
                       if route == "length" else {})},
        "env": cfg["env"], "target": cfg["target"],
        "eval": {"gamesPerOpponent": int(cfg["eval"]["gamesPerOpponent"]), "opponents": list(cfg["eval"]["opponents"]),
                 "gamesByOpponent": {str(k): int(v) for k, v in (cfg["eval"].get("gamesByOpponent") or {}).items()},
                 "concurrentGames": int(cfg["eval"]["concurrentGames"]), "searchAiOptions": cfg["eval"].get("searchAi") or {},
                 # eval.decks: evals' own decks, with decks' other settings; only written when set
                 **({"decks": resolve_decks({**{k: v for k, v in decks.items() if k != "weights"}, **cfg["eval"]["decks"]})} if cfg["eval"].get("decks") else {}),
                 **({"dealSeed": int(cfg["eval"]["dealSeed"])} if cfg["eval"].get("dealSeed") is not None else {}),
                 **({"rngPerGame": True} if cfg["eval"].get("rngPerGame") else {}),
                 # eval.servers N: a sharded eval uses only the first N inference servers; only written when set
                 **({"servers": eval_servers} if eval_servers else {}),
                 # eval.panel: the rotating deck panel (its decks default to the training pool, never with practice
                 # weights) and the opponents that play it; only written when set
                 **({"panel": {"decks": resolve_decks({**{k: v for k, v in decks.items() if k != "weights"},
                                                        **(cfg["eval"]["panel"].get("decks") or {})}),
                               "opponents": panel_opponents(cfg["eval"])}} if cfg["eval"].get("panel") else {})},
        # off (the default) leaves resolved.json as it was; the Node side reads an absent key as off
        **({"telemetry": {"behaviour": True}} if (cfg.get("telemetry") or {}).get("behaviour") else {}),
        **({"harness": {"botRollbackFix": True}} if (cfg.get("harness") or {}).get("botRollbackFix") else {}),
        **({"selfplay": {**({"recordAux": True} if sp.get("recordAux") else {}),
                         **({"recordHidden": True} if sp.get("recordAux") and sp.get("recordHidden") else {}),
                         **({"evalCache": int(sp["evalCache"])} if sp.get("evalCache") else {})}}
           if sp.get("recordAux") or sp.get("evalCache") else {}),
        # schema 1 (the default) leaves resolved.json as it was; tools/train-eval.ts checks it against RIFTFORGE_SCHEMA
        **({"encoder": {"schema": schema}} if schema != 1 else {}),
        "opponents": {"weights": opponent_weights(opp.get("weights")), "searchAiOptions": opp.get("searchAiOptions") or {},
                      # bestFull: the fixed `best` checkpoint plays at full strength (exploiter runs); only written when on
                      **({"bestFull": True} if opp.get("bestFull") else {}),
                      # bestValueTargets: best's full searches also recorded, value-only (exploiter runs); only written when on
                      **({"bestValueTargets": True} if opp.get("bestValueTargets") else {})},
    }


def write_resolved(cfg: dict) -> dict:
    r = resolve(cfg)
    rd = Path(r["runDir"])
    rd.mkdir(parents=True, exist_ok=True)
    (rd / "resolved.json").write_text(json.dumps(r, indent=1))
    (rd / "config.json").write_text(json.dumps(cfg, indent=1))
    return r
