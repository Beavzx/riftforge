# Riftforge: games against the Hard bot

This branch holds only game logs; there is no code here. Every human game against **Hard — trained net** in which the bot
plays one of the trained-net decks is saved by the website to its database. It is saved when the game ends, or when the
player leaves after turn 1. A scheduled task in the claude.ai chat copies new games here **every hour**. Ask the chat
"sync games" for an immediate copy.

```
games/YYYY-MM-DD/<id>.json   the database document: who/what/result fields + `record` + `log`
games/YYYY-MM-DD/<id>.txt    the readable game log, with a short header
index.csv                    one line per game: id, date, player, player deck, bot deck, sims, net step, result, turns
```

- `record` is a `riftforge-game/1` game record: the engine setup plus every action. `tools/review.ts` replays it exactly
  (`node --import tsx tools/review.ts <file> --player 0`). Seat 0 is the human and seat 1 is the bot.
- `status` is `finished` or `abandoned` (the player left mid-game). `result` is `player won`, `bot won` or `unfinished`.
- `step` and `sims` are the net's checkpoint and its search setting (16/32/96) at the time of the game.
- Who can upload: the artifact's owner, people invited to it as **Editor**, and org members at Contributor or above.
  Outside guests at Viewer can't write to the site's database.

Get them on the EPYC: `git fetch origin games && git worktree add ../riftforge-games games`, then
`git -C ../riftforge-games pull` (or a cron every few minutes).

`scripts/verify-game.mts` is the check the hourly copy runs before committing a game. The record must parse, every
action must be legal, and the replay must end on the turn and points the document gives. Run it from a riftforge
checkout: `node --import tsx <this branch>/scripts/verify-game.mts <game.json> <riftforge checkout>`.
