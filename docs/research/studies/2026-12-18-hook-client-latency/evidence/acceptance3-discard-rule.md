# Round 3 discard rule (fixed before any round 3 number was read)

- Samples here go through the local front (real hooks-server plus a fake Authentik on loopback). They do not cross the real gateway or the cluster, so the gateway `/healthz` check does not apply.
- A sample of our binary (SessionStart forms, phase samples) is discarded only if no `Server-Timing` row of the front falls inside the sample's start/end window (the hook did not reach the server, so there is no server timing). The `/bin/true` controls make no server request and are not subject to the rule.
- Never discarded for being slow. The count discarded is printed under every table.
- Applied by `../scripts/acceptance3-stats.py`; the window comes from `runs.tsv` (start/end in ms) joined with `server-timing.tsv`.
- Pushes use `git push -o ci.skip origin g13/accept` until told otherwise.
