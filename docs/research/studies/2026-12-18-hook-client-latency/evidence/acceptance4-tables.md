#### Part 1: one tool call per turn (all hooks of the session)

| Event | Variant | Measure | kept n | discarded | errors | p50 | p95 | max | n > 50 ms |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| PreToolUse | binary | B start to success | 112 | 0 | 0 | 15.5 | 20.0 | 25.0 | 0 |
| PreToolUse | binary | A Claude timer | 112 | 0 | 0 | 15.0 | 20.0 | 25.0 | 0 |
| PreToolUse | http | B start to success | 112 | 0 | 0 | 5.0 | 15.0 | 18.0 | 0 |
| PreToolUse | http | A Claude timer | 112 | 0 | 0 | 5.0 | 15.0 | 18.0 | 0 |
| PostToolUse | binary | B start to success | 112 | 0 | 0 | 15.0 | 18.4 | 125.0 | 1 |
| PostToolUse | binary | A Claude timer | 112 | 0 | 0 | 15.0 | 18.4 | 125.0 | 1 |
| PostToolUse | binary | C dispatch end to success | 112 | 0 | 0 | 16.0 | 20.4 | 127.0 | 1 |
| PostToolUse | http | B start to success | 112 | 0 | 0 | 3.0 | 4.4 | 9.0 | 0 |
| PostToolUse | http | A Claude timer | 112 | 0 | 0 | 3.0 | 4.4 | 8.0 | 0 |
| PostToolUse | http | C dispatch end to success | 112 | 0 | 0 | 5.0 | 8.0 | 12.0 | 0 |

#### Part 1, first hook of the session only (ord 1)

| Event | Variant | Measure | kept n | discarded | errors | p50 | p95 | max | n > 50 ms |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| PreToolUse | binary | B start to success | 28 | 0 | 0 | 16.0 | 21.0 | 22.0 | 0 |
| PreToolUse | binary | A Claude timer | 28 | 0 | 0 | 16.0 | 21.0 | 22.0 | 0 |
| PreToolUse | http | B start to success | 28 | 0 | 0 | 12.0 | 16.0 | 18.0 | 0 |
| PreToolUse | http | A Claude timer | 28 | 0 | 0 | 12.0 | 16.0 | 18.0 | 0 |
| PostToolUse | binary | B start to success | 28 | 0 | 0 | 15.0 | 18.0 | 21.0 | 0 |
| PostToolUse | binary | A Claude timer | 28 | 0 | 0 | 15.0 | 17.6 | 21.0 | 0 |
| PostToolUse | binary | C dispatch end to success | 28 | 0 | 0 | 17.0 | 20.6 | 24.0 | 0 |
| PostToolUse | http | B start to success | 28 | 0 | 0 | 3.0 | 4.6 | 8.0 | 0 |
| PostToolUse | http | A Claude timer | 28 | 0 | 0 | 3.0 | 4.6 | 7.0 | 0 |
| PostToolUse | http | C dispatch end to success | 28 | 0 | 0 | 6.0 | 8.0 | 12.0 | 0 |

#### Part 1, hooks 2 and later of the session

| Event | Variant | Measure | kept n | discarded | errors | p50 | p95 | max | n > 50 ms |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| PreToolUse | binary | B start to success | 84 | 0 | 0 | 15.0 | 19.0 | 25.0 | 0 |
| PreToolUse | binary | A Claude timer | 84 | 0 | 0 | 15.0 | 19.0 | 25.0 | 0 |
| PreToolUse | http | B start to success | 84 | 0 | 0 | 4.0 | 7.0 | 8.0 | 0 |
| PreToolUse | http | A Claude timer | 84 | 0 | 0 | 4.0 | 7.0 | 8.0 | 0 |
| PostToolUse | binary | B start to success | 84 | 0 | 0 | 15.0 | 18.8 | 125.0 | 1 |
| PostToolUse | binary | A Claude timer | 84 | 0 | 0 | 15.0 | 18.8 | 125.0 | 1 |
| PostToolUse | binary | C dispatch end to success | 84 | 0 | 0 | 16.0 | 20.0 | 127.0 | 1 |
| PostToolUse | http | B start to success | 84 | 0 | 0 | 3.0 | 4.0 | 9.0 | 0 |
| PostToolUse | http | A Claude timer | 84 | 0 | 0 | 3.0 | 4.0 | 8.0 | 0 |
| PostToolUse | http | C dispatch end to success | 84 | 0 | 0 | 5.0 | 7.8 | 12.0 | 0 |

#### Part 2: three parallel tool calls, per hook (hooks in turns of exactly 3)

| Event | Variant | Measure | kept n | discarded | errors | p50 | p95 | max | n > 50 ms |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| PreToolUse | binary | B start to success | 108 | 0 | 0 | 15.0 | 19.0 | 25.0 | 0 |
| PreToolUse | binary | A Claude timer | 108 | 0 | 0 | 15.0 | 19.0 | 25.0 | 0 |
| PreToolUse | http | B start to success | 108 | 0 | 0 | 6.0 | 15.6 | 19.0 | 0 |
| PreToolUse | http | A Claude timer | 108 | 0 | 0 | 6.0 | 15.6 | 19.0 | 0 |
| PostToolUse | binary | B start to success | 108 | 0 | 0 | 15.0 | 24.9 | 33.0 | 0 |
| PostToolUse | binary | A Claude timer | 108 | 0 | 0 | 15.0 | 24.9 | 33.0 | 0 |
| PostToolUse | binary | C dispatch end to success | 108 | 0 | 0 | 17.0 | 26.6 | 35.0 | 0 |
| PostToolUse | http | B start to success | 108 | 0 | 0 | 5.0 | 17.0 | 19.0 | 0 |
| PostToolUse | http | A Claude timer | 108 | 0 | 0 | 5.0 | 17.0 | 19.0 | 0 |
| PostToolUse | http | C dispatch end to success | 108 | 0 | 0 | 7.0 | 20.0 | 22.0 | 0 |

#### Part 2: per turn, the slowest of the three hooks

| Event | Variant | Measure | turns kept | turns dropped | p50 | p95 | max | n > 50 ms |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| PreToolUse | binary | B slowest | 36 | 0 | 17.0 | 20.8 | 25.0 | 0 |
| PreToolUse | binary | A slowest | 36 | 0 | 17.0 | 20.8 | 25.0 | 0 |
| PreToolUse | http | B slowest | 36 | 0 | 12.0 | 19.0 | 19.0 | 0 |
| PreToolUse | http | A slowest | 36 | 0 | 12.0 | 19.0 | 19.0 | 0 |
| PostToolUse | binary | B slowest | 36 | 0 | 18.0 | 28.0 | 33.0 | 0 |
| PostToolUse | binary | A slowest | 36 | 0 | 18.0 | 28.0 | 33.0 | 0 |
| PostToolUse | binary | C slowest | 36 | 0 | 20.0 | 30.0 | 35.0 | 0 |
| PostToolUse | http | B slowest | 36 | 0 | 11.0 | 18.0 | 19.0 | 0 |
| PostToolUse | http | A slowest | 36 | 0 | 11.0 | 18.0 | 19.0 | 0 |
| PostToolUse | http | C slowest | 36 | 0 | 14.0 | 21.0 | 22.0 | 0 |

Hooks per segment size in part 2 (variant, event: tool calls in the segment -> hooks): binary PostToolUse: 3->108; binary PreToolUse: 3->108; http PostToolUse: 3->108; http PreToolUse: 3->108

#### Load1 (at the end of the session) against the kept samples, measure B

| Part | Event | Variant | load | n | p50 | p95 | max | n > 50 ms |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| seq | PreToolUse | binary | < 2 | 108 | 15.0 | 20.0 | 25.0 | 0 |
| seq | PreToolUse | binary | >= 2 | 4 | 17.0 | 18.0 | 18.0 | 0 |
| seq | PreToolUse | http | < 2 | 108 | 5.0 | 15.0 | 18.0 | 0 |
| seq | PreToolUse | http | >= 2 | 4 | 5.5 | 14.5 | 16.0 | 0 |
| seq | PostToolUse | binary | < 2 | 108 | 15.0 | 18.6 | 125.0 | 1 |
| seq | PostToolUse | binary | >= 2 | 4 | 15.5 | 17.9 | 18.0 | 0 |
| seq | PostToolUse | http | < 2 | 108 | 3.0 | 4.6 | 9.0 | 0 |
| seq | PostToolUse | http | >= 2 | 4 | 3.0 | 3.0 | 3.0 | 0 |
| par | PreToolUse | binary | < 2 | 42 | 15.0 | 18.0 | 20.0 | 0 |
| par | PreToolUse | binary | >= 2 | 66 | 15.0 | 19.0 | 25.0 | 0 |
| par | PreToolUse | http | < 2 | 45 | 7.0 | 17.6 | 19.0 | 0 |
| par | PreToolUse | http | >= 2 | 63 | 5.0 | 14.9 | 19.0 | 0 |
| par | PostToolUse | binary | < 2 | 42 | 15.5 | 20.9 | 26.0 | 0 |
| par | PostToolUse | binary | >= 2 | 66 | 15.0 | 27.8 | 33.0 | 0 |
| par | PostToolUse | http | < 2 | 45 | 5.0 | 18.0 | 19.0 | 0 |
| par | PostToolUse | http | >= 2 | 63 | 5.0 | 15.9 | 18.0 | 0 |

#### Server-Timing total (hooks-server, ms), kept samples

| Part | Event | Variant | n | p50 | p95 | max |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| seq | PreToolUse | binary | 112 | 0.56 | 0.77 | 2.96 |
| seq | PreToolUse | http | 112 | 0.58 | 0.82 | 2.58 |
| seq | PostToolUse | binary | 112 | 0.57 | 0.83 | 4.67 |
| seq | PostToolUse | http | 112 | 0.57 | 0.78 | 3.02 |
| par | PreToolUse | binary | 108 | 0.49 | 0.63 | 0.74 |
| par | PreToolUse | http | 108 | 0.51 | 0.71 | 2.37 |
| par | PostToolUse | binary | 108 | 0.48 | 0.64 | 2.41 |
| par | PostToolUse | http | 108 | 0.48 | 0.67 | 0.86 |

Sessions: seq-binary: 28, seq-http: 28, par-binary: 36, par-http: 36
Health failures: 0 of 128 sessions
