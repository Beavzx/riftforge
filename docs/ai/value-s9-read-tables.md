# S9 tables: the value after A1 (made by tools/s9-read.py; numbers only)

Test: 2000 games, 64677 positions (written up to live.pt). Late: 2680 games, 87159 positions (the 24 h after live.pt). Pooled: both. Unseen games only. Every net scored by the same CPU scorer in 32-bit floats. Differences are row minus reference with a by-game 95% bootstrap interval (paired on the same positions); negative is better.

## A. Levels

| net | value error, test | value error, late | policy loss, test | policy loss, late |
|---|---|---|---|---|
| S9 A1 (seed 9, CPU) | 0.5688 | 0.5540 | 0.6951 | 0.6897 |
| S9 A1 + valueTargetQ 0.5 | 0.5609 | 0.5489 | 0.6944 | 0.6904 |
| S9 valueSampleFrac 0.125 | 0.5608 | 0.5493 | 0.6953 | 0.6910 |
| J3 GPU A1 (seed 1, bf16) | 0.5675 | 0.5552 | 0.6955 | 0.6902 |
| J3 GPU A3 = A1 + valueTargetQ 0.5 | 0.5588 | 0.5490 | 0.6949 | 0.6909 |
| J3 GPU D1 = reuse 3, valueSampleFrac 0.125 | 0.5635 | 0.5533 | 0.6957 | 0.6910 |
| J3 GPU baseline (valueSampleFrac 1) | 0.6141 | 0.5853 | 0.6974 | 0.6901 |
| J3 CPU baseline | 0.6061 | 0.5850 | 0.6973 | 0.6900 |
| live.pt (step 282,000) | 0.6113 | 0.5795 | 0.6955 | 0.6865 |

## B. Run-to-run spread: the same arm trained twice

| pair | value error, test | value error, late | value error, pooled | policy loss, pooled |
|---|---|---|---|---|
| S9 A1 minus J3 GPU A1, end of the day (other seed, other device) | +0.0013 [-0.0034, +0.0061] | -0.0011 [-0.0057, +0.0033] | -0.0001 [-0.0034, +0.0031] | -0.0005 [-0.0010, +0.0000] |
| S9 A1 minus J3 GPU A1, at 15/16 (other seed, other device) | +0.0018 [-0.0027, +0.0064] | -0.0017 [-0.0056, +0.0027] | -0.0002 [-0.0034, +0.0030] | -0.0004 [-0.0009, +0.0001] |
| S9 A1 minus J3 CPU A1, at 15/16 (other seed, same device) | +0.0013 [-0.0033, +0.0060] | +0.0006 [-0.0038, +0.0050] | +0.0009 [-0.0023, +0.0041] | -0.0004 [-0.0009, +0.0001] |
| J3 GPU A1 minus J3 CPU A1, at 15/16 (same seed, other device) | -0.0005 [-0.0029, +0.0018] | +0.0023 [+0.0003, +0.0042] | +0.0011 [-0.0004, +0.0026] | -0.0000 [-0.0002, +0.0002] |
| J3 GPU baseline minus J3 CPU baseline, end (same seed, other device) | +0.0080 [+0.0020, +0.0139] | +0.0004 [-0.0046, +0.0054] | +0.0036 [-0.0001, +0.0074] | +0.0001 [-0.0001, +0.0004] |

Spread S (protocol section 5: the largest pooled |difference| above) = **0.0036** (J3 GPU baseline minus J3 CPU baseline, end (same seed, other device)). The largest among the pairs with the S9 A1 in them: 0.0009.
Rule N's bar = the larger of S and 0.005 = **0.0050**.

## C. Validity of the S9 A1

| what | value error, test | value error, late | value error, pooled | bar | result |
|---|---|---|---|---|---|
| S9 A1 minus J3 GPU A1 | +0.0013 [-0.0034, +0.0061] | -0.0011 [-0.0057, +0.0033] | -0.0001 [-0.0034, +0.0031] | |pooled| at most 0.011 | pass |
| S9 A1 minus J3 GPU baseline (A1's effect; J3: -0.0372 pooled) | -0.0453 [-0.0546, -0.0364] | -0.0313 [-0.0381, -0.0248] | -0.0373 [-0.0431, -0.0321] | pooled at most -0.019, interval below 0 | pass |
| S9 A1 minus J3 CPU baseline (J3's CPU A1 at 15/16: -0.0327 pooled) | -0.0373 [-0.0461, -0.0284] | -0.0309 [-0.0381, -0.0241] | -0.0337 [-0.0391, -0.0286] | reported | - |

Early check (S9_A1@f00661 against J3cpu_A1@f00661): weights moved 3.253 against 3.259 from init.pt (ratio 1.00); unseen value error 0.5948 against 0.5945, apart +0.0003 [-0.0023, +0.0029]: pass.

## D. Arms against the S9 A1 (paired: same seed, same batches, same device)

| arm | value error, test | value error, late | value error, pooled | policy loss, test | policy loss, late | policy loss, pooled |
|---|---|---|---|---|---|---|
| A1 + valueTargetQ 0.5 | -0.0079 [-0.0110, -0.0046] | -0.0052 [-0.0079, -0.0024] | -0.0063 [-0.0084, -0.0041] | -0.0006 [-0.0010, -0.0002] | +0.0007 [+0.0004, +0.0010] | +0.0001 [-0.0001, +0.0004] |
| valueSampleFrac 0.125 | -0.0080 [-0.0118, -0.0042] | -0.0047 [-0.0082, -0.0015] | -0.0061 [-0.0088, -0.0036] | +0.0002 [-0.0002, +0.0007] | +0.0013 [+0.0009, +0.0017] | +0.0009 [+0.0006, +0.0012] |

## E. Arms against J3's GPU A1 (not paired in training: other seed, other device)

| arm | value error, test | value error, late | value error, pooled | policy loss, pooled |
|---|---|---|---|---|
| A1 + valueTargetQ 0.5 | -0.0066 [-0.0109, -0.0021] | -0.0063 [-0.0104, -0.0022] | -0.0064 [-0.0095, -0.0034] | -0.0004 [-0.0009, +0.0002] |
| valueSampleFrac 0.125 | -0.0067 [-0.0115, -0.0016] | -0.0059 [-0.0102, -0.0013] | -0.0062 [-0.0095, -0.0030] | +0.0004 [-0.0002, +0.0009] |

## F. The same contrasts in J3's GPU set (seed 1), and across the two sets

| pair | value error, test | value error, late | value error, pooled | policy loss, pooled |
|---|---|---|---|---|
| J3 GPU A3 minus J3 GPU A1 (A1 + valueTargetQ 0.5 against A1) | -0.0088 [-0.0121, -0.0055] | -0.0062 [-0.0090, -0.0035] | -0.0073 [-0.0094, -0.0052] | +0.0001 [-0.0001, +0.0004] |
| J3 GPU D1 minus J3 GPU A1 (reuse 3 with 0.125 against A1) | -0.0040 [-0.0088, +0.0006] | -0.0018 [-0.0059, +0.0021] | -0.0028 [-0.0058, +0.0003] | +0.0005 [-0.0001, +0.0011] |
| S9 A1 + valueTargetQ 0.5 minus J3 GPU A3 (the same arm twice) | +0.0022 [-0.0008, +0.0053] | -0.0001 [-0.0031, +0.0027] | +0.0009 [-0.0013, +0.0029] | -0.0005 [-0.0011, +0.0000] |
| S9 valueSampleFrac 0.125 minus S9 A1 + valueTargetQ 0.5 | -0.0001 [-0.0024, +0.0020] | +0.0004 [-0.0014, +0.0023] | +0.0002 [-0.0013, +0.0016] | +0.0007 [+0.0005, +0.0010] |

## G. Along the day: unseen value error on the test set at each scored snapshot

| share of the day's files | J3 GPU baseline | J3 GPU A1 | J3 CPU A1 | S9 A1 | S9 A1 + Q 0.5 | S9 0.125 | S9 0.5 | A1 + Q 0.5 minus S9 A1 | 0.125 minus S9 A1 |
|---|---|---|---|---|---|---|---|---|---|
| 0.06 | 0.5975 | - | - | 0.5948 | - | - | - | - | - |
| 0.25 | 0.5997 | 0.5786 | - | 0.5840 | 0.5717 | 0.5790 | - | -0.0124 [-0.0151, -0.0099] | -0.0051 [-0.0083, -0.0021] |
| 0.50 | 0.6017 | 0.5731 | - | 0.5738 | 0.5653 | 0.5686 | - | -0.0085 [-0.0114, -0.0056] | -0.0052 [-0.0090, -0.0017] |
| 0.75 | 0.6076 | 0.5667 | - | 0.5679 | 0.5612 | 0.5596 | - | -0.0068 [-0.0098, -0.0037] | -0.0083 [-0.0124, -0.0044] |
| 0.94 | 0.6119 | 0.5664 | 0.5669 | 0.5682 | 0.5609 | 0.5600 | - | -0.0073 [-0.0103, -0.0040] | -0.0083 [-0.0119, -0.0046] |
| end | 0.6141 | 0.5675 | - | 0.5688 | 0.5609 | 0.5608 | - | -0.0079 [-0.0110, -0.0046] | -0.0080 [-0.0118, -0.0042] |

## H. What each net still recognises of the games it trained on, and its calibration

In-window: positions of every 24th training file written in the last 12 h before live.pt (still in the window when an arm ends). Unseen, same age: test positions of the same 12 h. Gap = in-window minus unseen (negative: better on games it trained on). Calibration: slope of the result on the value over all test positions (1 = neither over- nor under-confident).

| net | in-window value error | unseen value error, same age | gap | calibration slope | error a rescaling removes |
|---|---|---|---|---|---|
| J3 GPU baseline | 0.4409 [0.4156, 0.4656] | 0.5952 [0.5506, 0.6421] | -0.1543 | 0.8768 [0.8499, 0.9040] | 0.0076 [0.0047, 0.0113] |
| J3 GPU A1 | 0.4851 [0.4594, 0.5114] | 0.5519 [0.5107, 0.5940] | -0.0668 | 0.9544 [0.9289, 0.9799] | 0.0010 [0.0002, 0.0024] |
| J3 GPU A3 | 0.4939 [0.4678, 0.5205] | 0.5443 [0.5036, 0.5856] | -0.0504 | 0.9802 [0.9550, 1.0056] | 0.0002 [0.0000, 0.0009] |
| S9 A1 | 0.4832 [0.4570, 0.5092] | 0.5502 [0.5088, 0.5935] | -0.0670 | 0.9562 [0.9305, 0.9823] | 0.0009 [0.0002, 0.0023] |
| S9 A1 + valueTargetQ 0.5 | 0.4907 [0.4647, 0.5167] | 0.5445 [0.5039, 0.5854] | -0.0538 | 0.9802 [0.9547, 1.0059] | 0.0002 [0.0000, 0.0009] |
| S9 valueSampleFrac 0.125 | 0.4951 [0.4689, 0.5220] | 0.5436 [0.5024, 0.5848] | -0.0485 | 0.9762 [0.9507, 1.0015] | 0.0003 [0.0000, 0.0011] |

## I. Rule N, applied to the numbers above (protocol section 5)

| arm | pooled, minus S9 A1 | gain at least the bar | interval below 0 | late | policy not higher by more than 0.003 | pooled, minus J3 GPU A1 | rule N |
|---|---|---|---|---|---|---|---|
| A1 + valueTargetQ 0.5 | -0.0063 [-0.0084, -0.0041] | yes (bar 0.0050) | yes | -0.0052 [-0.0079, -0.0024]: same sign | +0.0001 [-0.0001, +0.0004]: yes | -0.0064 [-0.0095, -0.0034] | **met** |
| valueSampleFrac 0.125 | -0.0061 [-0.0088, -0.0036] | yes (bar 0.0050) | yes | -0.0047 [-0.0082, -0.0015]: same sign | +0.0009 [+0.0006, +0.0012]: yes | -0.0062 [-0.0095, -0.0030] | **met** |
