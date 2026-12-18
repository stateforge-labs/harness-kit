# Protocol (fixed 2026-12-18, before any evidence was collected)

## Question

What design and build order should harness-kit use so that any coding-agent harness installs the hook clients
self-contained from the server side, and is the proposed server-hosted install route (G11) the right shape?

## Sources

- Primary, local: this repo at the branch base `38f5eb2` (`packages/hooks-server`, `packages/hooks/clients`,
  `docs/architecture.md`, `docs/decisions/0001`..`0005`); the eng-platform phase 21 spec and `plan.md` sections 20
  and 21 (read-only, other repo).
- Primary, external: each harness vendor's own documentation or source repository (Claude Code, Codex CLI, OpenCode,
  Gemini CLI, Cursor, pi). Read by Haiku subagents with tight briefs; their output is **reported**, and every claim
  I rely on is re-checked or marked as reported.
- Inclusion: pages that describe hooks, plugins, extensions, their install sources, auth on install, update and
  version pinning, for the current release of each harness as of 2026-12-18.
- Exclusion: blog posts, forum threads and search snippets, unless no primary source exists; then they are marked
  secondary and graded low. Pages that cannot be opened are listed as "not verified".

## Options to compare

- **A. Server-hosted install route (the proposal).** hooks-server serves per-harness artifacts and one install
  script behind the gateway login; artifacts built in CI from the image commit.
- **B. Harness-native distribution only.** Each harness's own channel: Claude Code marketplace in git, OpenCode
  npm package, Gemini extension from git, and so on; no harness-kit route.
- **C. One package.** An installer published as an npm package (`bunx ...`) or a single compiled binary (GitLab
  release), that writes every harness's config from files embedded in it.
- **D. Dotfiles.** Each machine's dotfiles carry the hook config (today's Claude Code path).
- **E. Mix.** Native channel where the harness has one that takes a URL with auth; a server route or package only
  for the bootstrap and the harnesses without one. Its exact split is set by the findings, not before.

## Criteria (fixed before scoring; weight in brackets; each option scored 0, 1 or 2)

1. **Coverage [3]:** works for Claude Code, Codex CLI and OpenCode now, and can add Gemini CLI, Cursor and pi
   without a new mechanism.
2. **Self-contained [3]:** a new machine reaches a working hook set with one command or one managed setting, without
   cloning a repo or editing dotfiles by hand (the owner's request).
3. **Trust and supply chain [3]:** few people can publish, the client can check integrity (pin or signature), the
   damage from a compromised route or store is bounded, and no secret is in any artifact.
4. **Updates and skew [2]:** a client learns of a new version without a manual step, and client/server version
   mismatch is detected or tolerated.
5. **Failure behaviour [2]:** agents keep working when the install source or hooks-server is down (fail open), and
   an install never leaves a half-written config.
6. **Cost [2]:** build effort and new infrastructure or operations to run it.
7. **Fit [2]:** fits ADR 0001..0005, the gateway and JWT model of phase 21, and the header helper.

Score = sum of weight x score; maximum 34. A tie is broken by criterion 3, then 2.

## Judging

The recommendation is the highest-scoring option, unless a criterion-3 score of 0 (a security showstopper) rules it
out. Each score cites findings. Confidence of the recommendation is the confidence of its weakest load-bearing
finding (rubric in the research skill's `evidence-grading.md`).

## Time box

Planned 3 h of wall time. External reading is limited to one Haiku pass per harness and one re-check pass.
