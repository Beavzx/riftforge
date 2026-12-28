## 2026-12-27: S9, the value after A1: `valueTargetQ: 0.5` is the next change to try (offline, CPU)

A CPU study on J3's bundle with A1 (`train.valueSampleFrac: 0.25`, live since restart 2c) as the baseline. Nothing in the
live run changed. Protocol (written before the arms ran): `docs/ai/value-s9-protocol.md`. Read:
`docs/ai/value-s9-read.md`, tables `docs/ai/value-s9-read-tables.md`. Evidence: `~/riftforge-evidence/2026-12-27-s9-value/`.

Results, on unseen games (2,000 test + 2,680 late games pooled; value error = mean (value - result)^2; arm minus the
A1 trained beside it; by-game 95% intervals):

- **Run-to-run spread.** A1 trained again with another seed (other batches, other card-identity dropout draws) on the
  CPU lands 0.0001 from J3's GPU A1 pooled (interval -0.0034 to +0.0031; test +0.0013, late -0.0011). The largest
  distance between two runs of one arm measured so far stays J3's two baselines, 0.0036.
- **A1 + `valueTargetQ: 0.5`:** -0.0063 (-0.0084 to -0.0041), policy loss +0.0001. J3's run of the same contrast: -0.0073.
- **`valueSampleFrac: 0.125`:** -0.0061 (-0.0088 to -0.0036), policy loss +0.0009 (+0.0006 to +0.0012).
- The two are level (+0.0002, interval -0.0013 to +0.0016). `valueSampleFrac: 0.5` was not run (three arms filled the
  30 hours). Not measured: strength, more than one day, the two changes together.

Recommended next live change, one line: `train.valueTargetQ: 0.5`. Gate: mean `fresh_v_mse` over the 24 h starting 24 h
after the restart not higher than the mean of the 24 h before it by more than 0.004, and mean `fresh_pi_ce` not higher
by more than 0.003; otherwise back to 0.25. The expected gain (about 0.005) is too small for a one-day threshold; the
read gives the 72-hour confirmation and the condition for restarting (`fresh_v_mse` settled after 2c).

Tooling added (offline harness only; the live trainer's code is untouched):

- `python/riftzero/abtrain.py`: arm key `seed` (batches, dropout draws, slot swaps, `valueSampleFrac` rows; the scorer
  keeps the bundle's seed). `train_arm` is split at the batch (`feed` / `tee`); alone it trains exactly as before.
- `python/riftzero/abshare.py` (new): arms with one seed train together on the same batches from one window in memory
  (about 100 GB for three arms instead of about 90 GB each). Bit-exact with each arm alone
  (`python/tests/test_ab_s9.py`; a golden run on J3's mini bundle before the counted run).
- `config/ab-arms-s9.yaml`, `scripts/s9/run-s9.sh` and `lib.sh` (limits: CPU only, 16 threads, nice 19, stop under
  60 GB available, sleep at 74 °C), `tools/s9-read.py`.
- `python/riftzero/probe.py`: the temporary file of a set's position list now carries the process id. Three scorers
  started together shared one name and one died before saving its scores (redone; no number changed).
