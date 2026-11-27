# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/febbiaullia/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/febbiaullia/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Re-encodes each 1280x720 RGBA screenshot as the smallest lossless PNG it can manage:
colour-type and palette reduction, per-row filter search (including brute force),
zlib level 9, and a zopfli-style optimal-parsing deflate for smaller streams.
Every pixel decodes back exactly, including fully transparent ones.

Built by an AI agent for make.fun's "Squeeze screenshots into the smallest PNG,
27 November 2026" bounty.
