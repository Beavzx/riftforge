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


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--run", default="runs/epyc-2")
    ap.add_argument("--bin", type=float, default=4.0, help="hours per bin")
    ap.add_argument("--since", help="only games after this: HH:MM today (or yesterday if later than now) or a unix time")
    ap.add_argument("--who", default="nn", help="player in the time table: nn (the net, default), searchai, bot or best")
    ap.add_argument("--opp", help="only games of this kind: self, searchai, bot or best (default all)")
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


if __name__ == "__main__":
    main()
