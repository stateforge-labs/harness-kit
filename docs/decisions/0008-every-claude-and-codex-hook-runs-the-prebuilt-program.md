# Every Claude and Codex hook runs the prebuilt program; a cold first hook may wait up to 1 s for the login

Status: **accepted** (owner decisions of 2026-12-20, relayed by the supervisor; the owner answered "yes and yes" to the two questions
below). Amends the [G13 plan](../plans/g13-fast-hook-client/plan.md) (D1 and D3) and the start-up wait of
[ADR 0007](0007-one-authentik-login-per-person-a-local-agent-holds-the-token.md) (its rule 6, "Fail open"). The rest of both stands.

Evidence: study R-2026-12-18-03, `docs/research/studies/2026-12-18-hook-client-latency/README.md` (F3, F4 and F10 for the transports;
F6 for the agent's start), and the G13 review and acceptance rounds recorded in MR !25.

## Context and Problem Statement

The G13 plan of 2026-12-18 gave Claude Code two transports. `SessionStart` ran the prebuilt `harness-hooks` command; the tool and
subagent events used Claude Code `http` hooks to a loopback listener of the login agent (the relay). The `http` path was the fastest
(study F4: ~2 ms to the agent), but it needed its own guards and units:

- a per-user key rendered into the hooks file, a `Host` and `Origin` check, and a peer-uid check from `/proc/net/tcp`;
- a port from a per-user range, a relay socket unit, and an installer proof that the port is held by the user's own units, with a
  "relay-untrusted" state when `SessionStart` found the port held by something else;
- Claude Code treats a refused or failed `http` hook as non-blocking, so a client that fails closed could not use it.

The prebuilt command alone already meets the warm targets (study F3: ~10 ms for the hook path; F10: ~16-21 ms p50 end to end).

A second question was the cold start. The agent holds no access token on disk (ADR 0007). After a reboot or 8 h idle, the first hook
starts the agent, which must refresh before it can post. Until now a fail-open hook waited at most 110 ms for that refresh and then
answered `{}`, so the first hook after a long idle was nearly always unchecked.

## Considered Options

1. **Keep `http` for Claude's tool events** (the plan of 2026-12-18). Rejected by the owner: one more transport, a loopback port with
   its guards, and no fail-closed path, for a few milliseconds per hook that the targets do not need.
2. **The prebuilt command for every Claude event, as for Codex.** Chosen.

For the cold start:

1. **A 110 ms wait, then `{}`** (the behaviour so far). The first hook after a long idle is nearly always unchecked.
2. **The first hook after a long idle may wait up to 1 s for the login; after that it stays fail-open.** Chosen.

## Decision Outcome

1. **Claude's hooks drop HTTP** (owner, 2026-12-20). The prebuilt program handles every Claude event, as it does for Codex. The
   loopback listener, its key, port, socket unit and proof, and the installer settings that only served them are removed. OpenCode keeps
   its in-process plugin (owner decision of 2026-12-18). The old shim stays the fallback for unknown platforms and versions.
2. **A cold first hook may wait up to 1 s for the login** (owner, 2026-12-20). After a reboot or a long idle, the hook that starts the
   agent may wait up to 1 second for the agent's first refresh. If the token is not there by then, the hook stays fail-open as agreed
   (`{}`). A client that fails closed keeps its rule: it waits up to the hook timeout and then denies.

## Consequences

- One transport for Claude Code and Codex. The capability matrix has no `http` row; fail-closed works for every Claude event.
- No loopback port is open for the hooks; the agent listens only on its 0600 unix socket.
- The warm targets stay (p50 <= 30 ms, p95 <= 50 ms per hook). Claude's tool events cost the command's ~16-21 ms instead of the
  `http` hook's ~5 ms (study F10).
- The first hook after a long idle takes up to about 1 s longer, and is checked when the refresh finishes in time.
- The cold target (<= 150 ms, owner acceptance of 2026-12-18) is now measured without the login wait (supervisor, 2026-12-20, within the
  owner's approval of the 1 s wait): everything outside the wait stays <= 150 ms, and the wait itself is at most 1000 ms before the
  hook answers `{}`. Installs that fail closed keep today's rule. The tests report both numbers, with and without the wait.
- Claude Code 2.1.353 loads a local marketplace plugin in place from the location it recorded, for one more session start after the
  marketplace path in settings changes (measured in a sandbox, 2026-12-20). So the first release's registered path
  (`$STATE/current/claude-marketplace`) serves the rendered prebuilt commands too, and it is never missing before `--uninstall`.
- An install, refresh or rollback switches state in one order (supervisor, 2026-12-20):
  - Before the `current` swap, the installer writes all of the new version directory and the Claude old path, rendered files
    included. The new version directory holds the files of every wired harness. A harness counts as wired when its OpenCode loader,
    Codex hooks.json or Claude settings entry points into our state. The harnesses this run selects get new files. The others keep
    the files of the version that runs now, and the install prints one line for each, naming its serial and the
    `--harness` run that updates it. The automatic refresh updates every wired harness. If the files of a wired harness that this
    run does not select are missing, the install stops before the swap and changes nothing.
  - After the swap, it writes only files outside the version directory, each by an atomic per-file rename (a temp file in the same
    directory). These files are the Codex hooks, the OpenCode loader, the Claude settings merge, the removal of old http entries,
    client.env and the install record.
  - Every mix of old and new files works. A run killed at any point leaves a state in which every harness runs only the prebuilt
    command or the kept shim, and the next install ends in the complete new state.

  The kill test proves this at each step. When a step cannot meet the rule, the step changes; the rule is not widened.

## Confirmation

End-to-end tests through the real server, in CI: the rendered Claude hooks use only the command; no listener on a TCP port; the cold
first hook waits for a slow refresh up to 1 s and then answers `{}`, and is checked when the refresh is faster; warm p50 <= 30 ms and
p95 <= 50 ms for Claude and Codex, and cold <= 150 ms without the login wait, hold as tests that print the cold time with and without
the wait. The final acceptance round of MR !25 measures them on the final head.
