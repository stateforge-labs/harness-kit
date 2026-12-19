| Form | kept n | discarded | p50 | p95 | max | n > 50 ms | p50 | p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| our binary, exec form | 100 | 0 | 25.0 | 28.0 | 50.0 | 0 | PASS | PASS |
| our binary, shell form | 100 | 0 | 26.0 | 29.0 | 62.0 | 1 | PASS | PASS |
| `/bin/true`, exec form | 100 | 0 | 12.0 | 14.0 | 35.0 | 0 | PASS | PASS |
| `/bin/true`, shell form | 100 | 0 | 13.0 | 16.0 | 19.0 | 0 | PASS | PASS |

Samples by load1 at the end of the run (below / at or above 2), kept samples:

| Form | load | n | p50 | p95 | max | n > 50 ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| fexec | < 2 | 66 | 25.0 | 28.0 | 50.0 | 0 |
| fexec | >= 2 | 34 | 25.5 | 29.0 | 39.0 | 0 |
| fshell | < 2 | 65 | 26.0 | 29.8 | 62.0 | 1 |
| fshell | >= 2 | 35 | 26.0 | 29.0 | 30.0 | 0 |
| texec | < 2 | 65 | 12.0 | 15.0 | 35.0 | 0 |
| texec | >= 2 | 35 | 12.0 | 13.3 | 14.0 | 0 |
| tshell | < 2 | 64 | 13.0 | 17.0 | 19.0 | 0 |
| tshell | >= 2 | 36 | 13.0 | 15.0 | 16.0 | 0 |
