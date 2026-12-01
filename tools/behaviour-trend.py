#!/usr/bin/env python3
"""Behaviour telemetry of the self-play workers over time (config telemetry.behaviour; src/ai/selfplay/telemetry.ts).

Reads runs/<run>/workers/w*-behaviour.jsonl (one line per finished game, both seats) and prints, per time bin, for the
chosen player (default the net):

  fd        moves into a battlefield holding an opposing facedown card, per seat-game, and the share conquered;
            ">m" = of the moves where the mover had more might there (facedown cards count 0)
  def       the same for battlefields with opposing units and no facedown card; empty = neither
  leave6    moves out of a battlefield the player held while on 6+ points, per seat-game; "emptied" = no unit left there
  equip     Equip activations per own turn;  runes t4/t6/t8 = runes in play at the end of the player's 4th/6th/8th turn
  Gloomist  share of Vex's free legend draw prompts accepted (n = prompts)
  adds      standalone Add activations per seat-game (not bare runes); unspent = share of the resources they added
            still in the pool at the end of that turn (an upper estimate)

Strategy probes (lines logged from 2026-12-01; older lines are skipped in this table), per time bin for the chosen
player, optionally one deck (--deck) and one optional prompt (--card). Diagnosis only, never a training signal: they show
whether self-play finds a deck's real plan by itself.

  conq/g hold/g  conquer and hold events per seat-game
  2+conq         share of own turns with two or more conquers (double conquer)
  move 1st       share of own turns whose first move-or-play was a standard move rather than a card from hand
  <card> yes     share of that card's optional prompts accepted; energy = mean ready runes + pool at the prompt;
                 low = share offered with 0-1 energy

    python3 tools/behaviour-trend.py --run runs/epyc-2 --deck home-rek-sai --card "Void Burrower"

Then the same columns by player (net vs the fixed opponents' seats in those games: SearchAI, rules bot, best) and by
deck, over the selected games. Counts only; no win rates.

    python3 tools/behaviour-trend.py --run runs/epyc-2 [--bin 4] [--since 13:43 | --since 1795959835] [--who nn] [--opp self]
"""
import argparse, glob, json, os, time
from datetime import datetime


def load(run):
    rows = []
    for f in glob.glob(os.path.join(run, "workers", "*-behaviour.jsonl")):
        for line in open(f):
            try:
                g = json.loads(line)
            except ValueError:
                continue
            if g.get("status") == "error":
                continue
            for s in g.get("seats", []):
                rows.append({**s, "t": g["t"], "opp": g.get("opp", "self")})
    rows.sort(key=lambda r: r["t"])
    return rows


def parse_since(s):
    if s is None:
        return None
    if ":" in s:
        h, m = map(int, s.split(":"))
        d = datetime.now().replace(hour=h, minute=m, second=0, microsecond=0)
        return d.timestamp() if d.timestamp() <= time.time() else d.timestamp() - 86400
    return float(s)


def pct(a, b):
    return f"{100 * a / b:.0f}%" if b else "-"


def per(a, b, d=2):
    return f"{a / b:.{d}f}" if b else "-"


def runes_at(rs, turn):
    v = [r["runesByTurn"][turn - 1] for r in rs if len(r["runesByTurn"]) >= turn]
    return f"{sum(v) / len(v):.1f}" if v else "-"


# (header, width) of each column; row() fills them in this order
COLS = [("seats", 6), ("fd/g", 5), ("conq", 5), (">m n", 5), (">m conq", 8), ("def conq", 9), (">m n", 5), (">m conq", 8),
        ("empty conq", 11), ("leave6/g", 9), ("emptied", 8), ("equip/t", 8), ("runes t4", 9), ("t6", 5), ("t8", 5),
        ("Gloomist", 9), ("(n)", 6), ("adds/g", 7), ("unspent", 8)]
HEADER = "".join(h.rjust(w) for h, w in COLS)


def row(rs):
    n = len(rs)
    fd, de, em = ([sum(r["attacks"][k][i] for r in rs) for i in range(4)] for k in ("fd", "def", "empty"))
    leave = sum(r["leaveHeld6"] for r in rs); emptied = sum(r["leaveHeld6Emptied"] for r in rs)
    equips = sum(r["equips"] for r in rs); turns = sum(r["turns"] for r in rs)
    gl = [sum(r["may"].get("Gloomist", [0, 0])[i] for r in rs) for i in (0, 1)]
    adds = sum(sum(r["adds"].values()) for r in rs); res = sum(r["addRes"] for r in rs); un = sum(r["addUnspent"] for r in rs)
    cells = [n, per(fd[0], n), pct(fd[1], fd[0]), fd[2], pct(fd[3], fd[2]), pct(de[1], de[0]), de[2], pct(de[3], de[2]),
             pct(em[1], em[0]), per(leave, n), pct(emptied, leave), per(equips, turns), runes_at(rs, 4), runes_at(rs, 6),
             runes_at(rs, 8), pct(gl[1], gl[0]), f"({gl[0]})", per(adds, n), pct(un, res)]
    return "".join(str(c).rjust(w) for c, (_, w) in zip(cells, COLS))


PCOLS = [("seats", 6), ("conq/g", 7), ("hold/g", 7), ("2+conq", 7), ("move 1st", 9), ("yes", 6), ("energy", 7), ("low", 6), ("(n)", 7)]
PHEADER = "".join(h.rjust(w) for h, w in PCOLS)


def prow(rs, card):
    rs = [r for r in rs if "conquerTurns" in r]
    n = len(rs)
    turns = sum(sum(r["conquerTurns"]) for r in rs)
    c = sum(r["scored"]["conquer"] for r in rs); h = sum(r["scored"]["hold"] for r in rs)
    dbl = sum(r["conquerTurns"][2] for r in rs); mv = sum(r["firstAct"]["move"] for r in rs)
    off = acc = esum = low = 0
    if card:
        for r in rs:
            off += r["may"].get(card, [0, 0])[0]; acc += r["may"].get(card, [0, 0])[1]
            e = r["mayEnergy"].get(card, [0, 0, 0]); esum += e[1]; low += e[2]
    cells = [n, per(c, n), per(h, n), pct(dbl, turns), pct(mv, turns), pct(acc, off) if card else "-",
             per(esum, off, 1) if card else "-", pct(low, off) if card else "-", f"({off})" if card else "-"]
    return "".join(str(x).rjust(w) for x, (_, w) in zip(cells, PCOLS))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--run", default="runs/epyc-2")
    ap.add_argument("--bin", type=float, default=4.0, help="hours per bin")
    ap.add_argument("--since", help="only games after this: HH:MM today (or yesterday if later than now) or a unix time")
    ap.add_argument("--who", default="nn", help="player in the time table: nn (the net, default), searchai, bot or best")
    ap.add_argument("--opp", help="only games of this kind: self, searchai, bot or best (default all)")
    ap.add_argument("--deck", help="strategy probes for this deck only, e.g. home-rek-sai")
    ap.add_argument("--card", help='optional prompt to follow in the probes, e.g. "Void Burrower"')
    a = ap.parse_args()
    rows = load(a.run)
    since = parse_since(a.since)
    if since is not None:
        rows = [r for r in rows if r["t"] >= since]
    if a.opp:
        rows = [r for r in rows if r["opp"] == a.opp]
    if not rows:
        print("no behaviour telemetry logged (telemetry.behaviour: true in the run config)"); return
    sel = [r for r in rows if r["who"] == a.who]
    t0 = rows[0]["t"]
    print(f"{a.run}: {len(rows)} seat-games{f', {a.opp} games only' if a.opp else ''}; time bins for {a.who}")
    print(f"{'bin start':20s}{HEADER}")
    bins = {}
    for r in sel:
        bins.setdefault(int((r["t"] - t0) // (a.bin * 3600)), []).append(r)
    for k, rs in sorted(bins.items()):
        print(f"{datetime.fromtimestamp(t0 + k * a.bin * 3600):%d %H:%M}".ljust(20) + row(rs))
    print(f"\n{'by player':20s}{HEADER}")
    for who in sorted({r["who"] for r in rows}, key=lambda w: (w != "nn", w)):
        print(f"{who[:19]:20s}{row([r for r in rows if r['who'] == who])}")
    print(f"\n{'by deck, ' + a.who:20s}{HEADER}")
    for deck in sorted({r["deck"] for r in sel}):
        print(f"{deck[:19]:20s}{row([r for r in sel if r['deck'] == deck])}")
    probe = [r for r in sel if "conquerTurns" in r and (not a.deck or r["deck"] == a.deck)]
    if probe:
        print(f"\nstrategy probes, {a.who}{', ' + a.deck if a.deck else ''}{', ' + a.card if a.card else ''}")
        print(f"{'bin start':20s}{PHEADER}")
        pb = {}
        for r in probe:
            pb.setdefault(int((r["t"] - t0) // (a.bin * 3600)), []).append(r)
        for k, rs in sorted(pb.items()):
            print(f"{datetime.fromtimestamp(t0 + k * a.bin * 3600):%d %H:%M}".ljust(20) + prow(rs, a.card))
        print(f"\n{'by player':20s}{PHEADER}")
        for who in sorted({r["who"] for r in rows}, key=lambda w: (w != "nn", w)):
            pr = [r for r in rows if r["who"] == who and (not a.deck or r["deck"] == a.deck)]
            print(f"{who[:19]:20s}{prow(pr, a.card)}")


if __name__ == "__main__":
    main()
