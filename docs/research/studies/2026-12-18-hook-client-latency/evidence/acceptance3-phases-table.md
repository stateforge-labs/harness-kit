#### Whole hook, our binary SessionStart spawned by a Python harness (spawn to exit), four series interleaved

| Series | n kept | discarded | p50 | p95 | max | n > 50 ms | load1 range |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| direct (relay re-check on, as installed) | 150 | 0 | 14.1 | 17.0 | 19.5 | 0 | 0.65 to 0.86 |
| through the timing proxy | 150 | 0 | 14.3 | 17.6 | 20.5 | 0 | 0.62 to 0.86 |
| `HOOK_RELAY_HTTP=0` (re-check off) | 150 | 0 | 14.0 | 17.2 | 21.0 | 0 | 0.62 to 0.86 |
| re-check on, empty `/proc/net` tables (seam) | 150 | 0 | 14.1 | 17.3 | 19.7 | 0 | 0.65 to 0.86 |

#### Phase split of the proxied series (n = 150, ms, wall clock of one machine)

| Phase | p50 | p95 | max |
| --- | ---: | ---: | ---: |
| process start to the agent socket connect | 10.1 | 12.9 | 15.5 |
| connect to the request fully sent | 0.5 | 0.7 | 0.7 |
| time in the agent (request sent to reply, includes the gateway and server round trip) | 1.6 | 2.1 | 4.2 |
| reply to process exit | 1.9 | 2.6 | 4.1 |
| of which Server-Timing total (hooks-server) | 0.4 | 0.6 | 3.0 |
| of which front to server round trip | 0.8 | 1.1 | 3.4 |

#### The slowest samples (all series): which phase grew

| series | i | load1 | total | start to connect | agent | server total | front rtt |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| nowatch | 32 | 0.68 | 21.0 | - | - | 0.46 | 0.847 |
| proxy | 8 | 0.65 | 20.5 | 15.1 | 2.2 | 0.39 | 1.086 |
| emptyproc | 117 | 0.85 | 19.7 | - | - | 0.50 | 0.913 |
| direct | 46 | 0.70 | 19.5 | - | - | 0.53 | 0.988 |
| proxy | 6 | 0.65 | 19.4 | 12.6 | 2.1 | 0.44 | 1.015 |
| direct | 4 | 0.65 | 19.3 | - | - | 0.48 | 0.851 |
| emptyproc | 7 | 0.65 | 19.3 | - | - | 2.24 | 2.773 |
| proxy | 14 | 0.65 | 19.3 | 15.5 | 1.6 | 0.44 | 0.823 |

#### Cost of the SessionStart relay re-check (paired by iteration, ms; positive = the re-check adds time)

| Comparison | n pairs | median diff | mean diff | p95 of diff |
| --- | ---: | ---: | ---: | ---: |
| direct minus nowatch | 150 | 0.2 | 0.1 | 3.6 |
| direct minus emptyproc | 150 | -0.1 | 0.1 | 3.3 |
