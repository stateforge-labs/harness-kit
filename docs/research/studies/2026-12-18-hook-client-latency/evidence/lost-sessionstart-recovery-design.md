> Status: design input for the owner decision on cold SessionStart. This recovery is NOT built; it is the fallback option if the owner chooses neither A nor F.

# Lost SessionStart answer: what is lost, and how to recover

Repo: g12-int (perf/aot-hook-client). Local: Claude Code 2.1.353, Codex 0.179.0. No prompts were sent. The Authentik token and API were not used.

## 1. What a `{}` SessionStart loses

- The SessionStart text is `rules.sessionStart` (`packages/hooks-server/src/policy/checks.ts:255`, from `policy.contexts.session_start`). `packages/hooks/src/core/policy.ts:12-13` returns it only for `Kind.SessionStart`.
- SubagentStart gets a different text, `subagent_start` (`checks.ts:256`, `policy.ts:14-15`). It is aimed at the subagent and does not repeat the main-session text.
- PreToolUse gets only `spawnAdvice` (`policy.ts:16-18`, `adapters/claude/spawn.ts:18`). That is a short advisory about an Agent brief. It fires only for Agent calls, and `checks.ts:217` clears it after the judgment. It is not the policy text.
- PostToolUse and SubagentStop return `{}` (`policy.ts:19-20`).
- Installed events (`packages/hooks-server/scripts/lib/client-config.ts:21-27`): SessionStart, SubagentStart, PreToolUse (matcher `Agent|Bash`), PostToolUse (matcher `Agent`), SubagentStop. UserPromptSubmit is not installed. `packages/hooks/src/capabilities/constants.ts:39-40` lists the same set for Codex.
- The text is delivered ONLY at SessionStart. After a cold-start `{}`, the session does not get it again by any installed event.
- The loss lasts until the next SessionStart for that session. SessionStart fires again with `source` = resume, clear, compact or fork (`adapters/claude/enums.ts:33`; Claude doc: "run again on resume"). Without one of those, the session misses the text for its whole life. Subagents keep their own SubagentStart text.

## 2. Events that can carry `additionalContext`

Accessed 2026-12-19. "Doc" means documented. "Source" means read in source. "Local" means seen in our own code or in the local binary.

| Harness | Event | Carries (yes/no) | Version | Source | Evidence kind |
|---|---|---|---|---|---|
| Claude | SessionStart | yes | 2.1.353 | https://code.claude.com/docs/en/hooks (2026-12-19); `adapters/claude/output.ts:7`; measured in `evidence/acceptance-run2/acceptance-claude-hook-lines.txt:12` ("provided additionalContext (662 chars)") | documented + measured |
| Claude | SubagentStart | yes | 2.1.353 | same doc; `acceptance-claude-hook-lines.txt:19` | documented + measured |
| Claude | UserPromptSubmit | yes ("alongside the submitted prompt") | 2.1.353 | same doc; `output.ts:7` | documented |
| Claude | UserPromptExpansion | yes | 2.1.353 | same doc | documented |
| Claude | PreToolUse | yes ("next to the tool result") | 2.1.353 | same doc; `output.ts:7` | documented |
| Claude | PostToolUse, PostToolUseFailure, PostToolBatch | yes | 2.1.353 | same doc; `output.ts:7` lists the first two; the `PostToolBatch` string is in the local binary | documented + local |
| Claude | Stop, SubagentStop | yes ("end of the turn"; the conversation continues) | 2.1.353 | same doc. Our `output.ts:8` treats these as stop events, not context | documented |
| Claude | PostModelSwitch | yes | 2.1.353 | same doc | documented |
| Codex | SessionStart | yes ("added as extra developer context") | 0.179.0 | https://learn.chatgpt.com/docs/hooks (2026-12-19); `adapters/codex/output.ts:7` | documented |
| Codex | UserPromptSubmit | yes | 0.179.0 | same doc; `codex/output.ts:7` | documented |
| Codex | PreToolUse | yes | 0.179.0 | same doc | documented |
| Codex | PostToolUse | yes | 0.179.0 | same doc. Our `codex/output.ts:7` omits it | documented |
| Codex | SubagentStart | yes ("for the subagent") | 0.179.0 | same doc | documented |
| Codex | SubagentStop, Stop, PreCompact, PostCompact, PermissionRequest | no | 0.179.0 | same doc | documented |

The Codex page gives no per-field version. The matrix `CheckedVersion.Codex` is 0.177.4 (`constants.ts:23`), so 0.179.0 is not yet re-checked. I did not read the local Claude or Codex bundles for the output schema. The grep of the 324 MB Claude binary was only a string check. Doc claims about 2.1.353 are therefore documented, not measured. The Codex version is UNMEASURED beyond `codex --version`.

## 3. Best carrier

- Claude: the best carrier is UserPromptSubmit. It fires on every prompt and cannot be filtered by matcher. It also fires for turns Claude starts on its own.
  - Cost: one new event to install in `ENG_HOOKS` and in `CLAUDE_EVENTS`. The matrix needs an aot row (derived 15/21 ms p50/p95, `matrix.ts:84-93`) and a shim fallback. It adds that latency to every prompt, but only a cheap local lookup is needed. After a session is delivered, the agent answers `{}` straight from its memory.
  - Fallback: PreToolUse (`Agent|Bash`) needs no new install. A session that runs neither tool never gets it.
  - PostToolUse (`Agent` only) is too narrow.
- Codex: the best carrier is UserPromptSubmit. It is not installed today, so it needs the same new event. PreToolUse is the no-install fallback. Our `codex/output.ts:7` already allows context for UserPromptSubmit and PreToolUse.
- A session that never sends a prompt again: it gets nothing from UserPromptSubmit. The PreToolUse fallback helps only if it runs a tool. Accept this gap. Without a prompt there is nothing to steer.
- Resumed, cleared or compacted sessions: SessionStart fires again with a new `source`. If that answer is also `{}`, the memory entry stays pending and the next carrier delivers.
- Subagents: SubagentStart fires per subagent and carries its own text. The main-session text must not go to subagents. The memory is keyed by the main `session_id` only. Check that a subagent's UserPromptSubmit or PreToolUse payload does not consume the parent's pending entry. This needs a fixture check (UNMEASURED).
- Delivery is once per session if the agent clears the entry only after its answer is written. The risk is a hook timeout (10 s, `HOOK_TIMEOUT_S`) after the agent has cleared the entry. That would lose the text. Clear the entry at the next event, or on proof of delivery.
- Memory across an idle exit: the agent exits after 8 h idle (`DEFAULT_IDLE_S = 28_800`, `packages/hooks/clients/agent/settings.ts:7`). An in-memory set would vanish, so a session that was open across the exit and had a lost SessionStart would never recover. Use a 0600 file under the agent's state dir. Make it a bounded set (cap and TTL). Do not store the text, only session ids and a policy sha. Re-delivery after an exit is a harmless duplicate. Dropping the entry is a silent loss.

## 4. Codex

Codex has SessionStart with `additionalContext` (documented, 0.179.0), and the later carriers listed above (UserPromptSubmit, PreToolUse, PostToolUse). SessionStart also fires with `source` = resume (documented). Codex SessionStart under mcp_tool fails at launch (`README.md:190`), so it stays a command hook.
