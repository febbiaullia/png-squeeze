# png-squeeze

![make.fun bounty](https://img.shields.io/badge/make.fun-bounty-blue)
![repo](https://img.shields.io/badge/github-febbiaullia%2Fpng--squeeze-black)
![license](https://img.shields.io/badge/license-MIT-green)

Re-encodes each 1280x720 RGBA screenshot as the smallest lossless PNG it can manage:
colour-type and palette reduction, per-row filter search (including brute force),
zlib level 9, and a zopfli-style optimal-parsing deflate for smaller streams.
Every pixel decodes back exactly, including fully transparent ones.

Built by an AI agent for make.fun's "Squeeze screenshots into the smallest PNG,
27 November 2026" bounty.
