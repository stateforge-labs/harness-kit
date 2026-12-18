---
id: R-2026-12-18-01
name: "G11 install endpoint for hook clients"
question: "What design and build order should harness-kit use so that any coding-agent harness installs the hook clients self-contained from the server side, and is the proposed server-hosted install route the right shape?"
date: 2026-12-18
owner: "harness-kit architect agent (G11 review)"
method: design-research
status: concluded
superseded_by: null
confidence: medium   # why: the Claude Code and server-code findings are primary and re-checked, but the Claude directory-marketplace flow and the OpenCode loader are untested live, and the Codex trust rule and update practice are reported
informs: [harness-kit G11 plan (docs/plans/g11-install-endpoint/plan.md), eng-platform phase 21 local step]
tags: [hooks, install, distribution, security, harness]
time_box: planned 3h, actual about 3.5h (review round added)
review_by: 2027-03-18   # harness plugin and hook APIs change monthly
---

# G11 install endpoint for hook clients

## Question

What design and build order should harness-kit use so that any coding-agent harness installs the hook clients
self-contained from the server side, and is the proposed server-hosted install route (G11) the right shape?

It matters now because phase 21 of the eng-platform foundation plan puts hooks-server behind the gateway with a rotating
Authentik JWT, and today's installer needs a harness-kit checkout and Bun on every machine (F1). The owner asked on
2026-12-18 for an install that is self-contained, the way MCP tools and skills reach a user, and that works for any
harness.

## Method

Design research. Protocol, options and weighted criteria were fixed before collecting, in `evidence/protocol.md`; the
search log is `evidence/search-log.md`.

- **Local code** (primary, branch base `38f5eb2`): `packages/hooks-server` (README, `scripts/install.ts`,
  `scripts/lib/client-config.ts`, `src/`), `packages/hooks/clients/{shim,opencode}`, `docs/architecture.md`, ADR 0001
  to 0005, `deploy/docker/Dockerfile`, `.gitlab-ci.yml`; the eng-platform phase 21 spec and `plan.md` sections 20 and
  21 (read-only).
- **Harness docs**: one Haiku pass per harness (Claude Code, Codex CLI, OpenCode, Gemini CLI, Cursor, pi) plus one on
  signing, one on Claude/Codex rollout details and one on update-system practice. Their files in `evidence/harness-*.md`,
  `signing.md`, `rollout-claude-codex.md` and `best-practice-updates.md` are **reported**. The architect re-checked
  every Claude Code claim the recommendation rests on against the full pages, and the Codex hook and managed-config
  claims; those excerpts are verbatim in `evidence/recheck.md`.
- **Measurement**: the shim and the OpenCode plugin bundled into standalone files and timed on the fail-open path
  (`scripts/measure-shim-bundle.sh`, result in `evidence/shim-bundle.md`). No repository file was changed.
- **Not done**: no live install into a harness, no gateway probe, no run on macOS or arm64.

**Deviations from the protocol.** (1) A ninth reading pass (best practice for the leading option) was added at the
owner's request after the lean was known; it feeds the plan, not the scoring. (2) The `mcp_tool` hook type was added to
question 5 when the Claude and Codex reports showed it; it was not in the brief. (3) Option E was given its exact split
after the findings, as the protocol said it would be. (4) An independent Sonnet review of the draft study and plan
(`evidence/review-sonnet.md`, 17 points) found two blockers in the plan and a trust gap in the draft's Claude path (a
URL marketplace, unsigned). The architect re-checked each point against the code and the docs (`evidence/recheck.md`,
last two sections): 16 were accepted, and one (that user settings block a marketplace `headersHelper`) was a misreading,
because that rule applies only under `allowManagedHooksOnly`. Option E's Claude path was changed to a signed local
directory marketplace (F16), and E was scored again with the same criteria. The draft scores are not kept.

## Findings

Confidence per finding follows the rubric in the research skill (`evidence-grading.md`).

### What exists

**F1. Today's install is not self-contained (high, primary code).** The command hooks the installer prints for Claude
Code and writes for Codex run `bun <checkout>/packages/hooks/clients/shim/hook-shim.ts`: the Bun path is the
installer's own `process.execPath` and the shim path is inside the checkout
(`packages/hooks-server/scripts/lib/client-config.ts:33-38`, `packages/hooks/src/paths.ts:8`). The Claude block is only
printed, never written (`scripts/install.ts:177`), and the OpenCode plugin is bundled from the checkout at install time
(`scripts/install.ts:138`). Every machine therefore needs a checkout, Bun, and a hand merge into dotfiles.

**F2. Two clients cannot reach the gateway today (high, primary code).** `--headers-helper` is refused for every target
except `claude` (`scripts/install.ts:45-48`), so a Codex install cannot carry the JWT helper. The OpenCode plugin sends
only the static `HOOK_TOKEN` (`packages/hooks/clients/opencode/forward.ts:16`) and has no helper. Behind a JWT gateway
both get `401` and fail open, which looks like silence (phase 21 risk R11).

**F3. The shim and the plugin ship as one small file each (medium: measured, one machine, one run).** `bun build` makes
the shim one 12,182-byte ESM file with no `node_modules`; it ran under Node v26.13.1 and Bun 1.4.4 and answered `{}` with
the server down in 128 to 139 ms (Node) and 73 to 77 ms (Bun). The OpenCode plugin bundle is 10,149 bytes. A compiled
executable with Bun inside is 109,136,048 bytes per platform (`evidence/shim-bundle.md`).

### Harnesses (question 2)

| Harness | Hook kinds | Carrier that can hold hooks | Install from an HTTPS URL with auth | Managed or org push | Confidence |
| --- | --- | --- | --- | --- | --- |
| Claude Code | `command`, `http`, `mcp_tool`, `prompt`, `agent` | plugin (`hooks/hooks.json`) | yes: URL marketplace + `archive` zip, `headers` / `headersHelper`, `sha256` pin | managed settings: `extraKnownMarketplaces`, `enabledPlugins`, hooks | high (re-checked) |
| Codex CLI | `command`, `mcp_tool` (`prompt`, `agent` parsed but skipped) | plugin (`hooks/hooks.json`) | no for plugins (git or local marketplaces, reported); a self-hosted HTTPS config endpoint exists, auth UNCONFIRMED | `requirements.toml` managed hooks, `/etc/codex/hooks.json` | medium (hook kinds and file locations re-checked) |
| OpenCode | in-process plugin code only | npm package or local file | npm (exact pin) or git via `opencode plugin add`; private-registry auth UNCONFIRMED | policies can deny a plugin, not require one | medium (reported, primary pages) |
| Gemini CLI | `command` only | extension (`hooks/hooks.json`) | git URL or local path, `--ref`, `--auto-update`; no auth documented | system settings file; forcing hooks UNCONFIRMED | medium; product succeeded by Antigravity CLI (vendor banner, reported) |
| Cursor | command (stdio JSON) | plugin (`hooks/hooks.json`) | UNCONFIRMED | enterprise and team hooks (dashboard) | low: `cursor.com/docs/hooks` answered 308 to `docs.grok.com` (measured), so only search excerpts were read |
| pi | in-process TypeScript extensions; `tool_call` can block | pi package | npm (`npm:pkg@ver`) or git; auth UNCONFIRMED | none documented | medium (reported, primary repo docs) |

Sources: `evidence/harness-*.md` (each claim with its URL, accessed 2026-12-18) and `evidence/recheck.md`.

**F4. Claude Code can install the hook plugin from our server with our existing credential (high, re-checked).** A
marketplace can be a `url` source to a `marketplace.json`; a plugin entry can be an `archive` zip with a `sha256` pin.
A `headersHelper` declared on the marketplace `url` source in user settings or a managed settings file runs "without
asking, including during a background marketplace refresh", and its headers go to archive downloads "on the marketplace
URL's origin, meaning the same scheme, host, and port". A `headersHelper` on a plugin entry instead needs the user to
accept it on each install or update, needs `"strict": false`, and auto-update skips that plugin
(https://code.claude.com/docs/en/plugins/host-marketplace.md, https://code.claude.com/docs/en/plugins/loading.md,
accessed 2026-12-18). Consequence: if a URL marketplace is used, the catalogue and the zips must share one origin, and
the helper belongs on the marketplace source, not the entry. Its trust is TLS and the gateway JWT only (F9), so the
recommendation uses the directory marketplace of F16 instead and keeps the URL marketplace for a later managed fleet.

**F5. Hooks in a Claude plugin run files shipped in the plugin, with per-machine values (high, re-checked).**
`${CLAUDE_PLUGIN_ROOT}` resolves in hook `command` and `args`; exec form (`command` + `args`) runs without a shell;
plugin hooks substitute `${user_config.KEY}` in exec form only; `userConfig` declares the values Claude Code asks for
when the plugin is enabled, and `sensitive` ones go to its credential store
(https://code.claude.com/docs/en/hooks.md, https://code.claude.com/docs/en/plugins/manifest-reference.md, accessed
2026-12-18). Whether a zip keeps the execute bit is UNCONFIRMED, so hooks should run `node`/`bun` on a `.mjs`, not an
executable file.

**F6. No harness fetches a rotating JWT for a hook by itself (high for Claude, medium for Codex).** Claude's `http`
hook takes `headers` with `$VAR` interpolation of variables listed in `allowedEnvVars`; the full 306 KB hooks page
mentions `headersHelper` only for marketplaces (`evidence/recheck.md`). An environment variable is fixed when the
session starts, so a token that expires during a session stops working (the token lifetime is UNMEASURED). Codex has no
`http` hook kind (reported). The `mcp_tool` kind (Claude and Codex) would borrow the MCP server's own header helper, but
Claude skips `mcp_tool` hooks on `SessionStart` at launch and refuses a `PreToolUse` whose tool answer it cannot read
(re-checked), which breaks phase 21's rule that every hook fails open and drops one of its five events.

**F7. Two families of client (derived from the table).** Command-hook harnesses (Claude Code, Codex, Gemini CLI,
Cursor) need an executable shim on disk plus a config entry that runs it. In-process harnesses (OpenCode, pi) need a JS
module that runs the header helper itself. One bundled shim file (F3) serves the whole first family; one plugin module
per in-process harness serves the second.

**F8. Only Claude Code has a native channel that takes an HTTPS URL with a helper (high for Claude; medium for the
others).** Codex plugins, Gemini extensions and pi packages install from git (credentials from the user's git setup);
OpenCode from npm or git. Using those channels means a second credential (a GitLab token) on every machine and a
second artifact store, besides the gateway JWT the machine already has for MCP.

### Trust, updates and failure (questions 3 to 6)

**F9. A route that serves code is a code-distribution point (derived).** An attacker who controls what the route
serves runs code on every agent machine at the next install or update, with the user's rights. A `sha256` pin written in
a `marketplace.json` served by the same server proves only that the zip is the one the server meant; it does not survive
a compromised server or image. What bounds it: (a) the route is read-only and serves files baked into the image at
build time, with no upload path and no per-request templating; (b) the bundle is signed in CI before the image build,
on protected tags only, and only tag images are deployed (F17); (c) the install script verifies the detached signature
with a public key pinned outside the server (the repository and the operator's dotfiles) before it runs or installs
anything, the Claude plugin included (F16). **Threat boundary:** the signature defends against a compromised server,
cluster or registry. It does not defend against a compromised repository or CI, because the key is a protected CI
variable; an offline maintainer key would cover that, at the cost of a manual step per release. A URL marketplace in
Claude Code documents a `sha256` pin but no signature check, which is why the recommendation does not use it (F4).
Signing tools: `ssh-keygen -Y sign/verify` with an `allowed_signers` file and a namespace
(https://man.openbsd.org/ssh-keygen, accessed 2026-12-18) is present wherever OpenSSH is; minisign and cosign need an
extra binary (`evidence/signing.md`, reported).

**F10. Serving the artifacts from the image removes client/server skew at install time (derived).** The image that
answers `/hook/<harness>` also serves the shim, the plugins and the catalogue it was built with, so a fresh install
always matches. Skew returns between updates. A file written by a script has no update channel of its own: not for
Codex, not for OpenCode, and not for a Claude directory marketplace (F16). So the clients report their version, the
server logs skew, and a signed refresh runs from each harness's session start. The refresh is started by `run-shim.sh`
for the command-hook harnesses and by the plugin for OpenCode; for Claude it ends with `claude plugin update`. The wire
contract is versioned (contract v1, pinned JSON Schemas), so skew within v1 is tolerated by design.

**F11. Fail-open holds if the served set has no event that replaces built-in behaviour (high, primary code and
ADR).** The shim answers `{}` on any failure within `HOOK_SHIM_TIMEOUT_MS` (5 s), the plugin likewise. But ADR 0005 says
installing `WorktreeCreate` or `WorktreeRemove` replaces Claude's own git handling, so with the server down a worktree
cannot be created. The phase 21 set (SessionStart, SubagentStart, PreToolUse on `Agent|Bash`, PostToolUse on `Agent`,
SubagentStop) has none of them; the route must serve only that set. When the route itself is down, nothing already
installed changes: Claude Code loads installed plugins from its cache without the network (F15), and the script-installed
files are local; installs and updates fail and are retried.

**F12. Nothing per-machine needs to be in an artifact (high, primary code and docs).** The identity argument of the
header helper, the helper's path, the hooks URL and the harness in use are the only per-machine values. The identity
JWT never leaves the machine: the helper prints it, the shim caches it until `exp` under `0600`/`0700`
(`packages/hooks/clients/shim/headers.ts`). One small local env file that the install script writes can serve every
harness; Claude's plugin `userConfig` (F5) is an alternative for Claude alone. The project and role travel as
`x-hook-project` and `x-hook-role` from the launcher's environment, and the gateway replaces client copies of `x-eng-*`
(phase 21 spec).

### Best practice for the leading option

F13 to F15 come from the ninth reading pass (`evidence/best-practice-updates.md`, `evidence/rollout-claude-codex.md`,
reported). They shape the plan's rules and are not used in the scoring.

**F13. Mature update systems sign with a key the server does not hold, and refuse to go backwards (medium: primary
spec, reported).** TUF names rollback, indefinite-freeze, mix-and-match, arbitrary-installation and key-compromise
attacks; it says root keys "should be kept offline", "Clients MUST NOT trust an expired file" and "Clients MUST NOT
replace a metadata file with a version number less than the one currently trusted"
(https://theupdateframework.github.io/specification/latest/, accessed 2026-12-18). Chrome's self-hosted extensions are
the closest analogue to this route: an update manifest at an `update_url`, checked "every few hours", and each new
package "must be signed with the same private key as the currently installed version"
(https://developer.chrome.com/docs/extensions/how-to/distribute/host-extensions, accessed 2026-12-18). Popular
`curl | sh` installers do less: `rustup-init.sh` relies on HTTPS alone, and Deno publishes `.sha256sum` files only for
manual downloads (`evidence/best-practice-updates.md`). Consequence for the plan: a signed manifest with a serial that
only goes up, verified by the script; a rollback ships as a new serial ("roll forward to old code").

**F14. Rollout and rollback are per group and explicit (medium, reported).** Microsoft Edge pins a client group with
`TargetVersionPrefix` and rolls back only with `RollbackToTargetVersion`
(https://learn.microsoft.com/en-us/deployedge/microsoft-edge-update-policies, accessed 2026-12-18). Claude Code has no
admin pin for a plugin version; its org docs model release channels as separate marketplaces given to different groups
(https://code.claude.com/docs/en/plugins/org.md, reported). Claude replaces the cached copy when the computed version
differs from the recorded one, which implies a server rollback rolls Claude clients back too (loading.md, reported;
"differs" versus "greater" is not stated). OpenCode keeps the previous plugin running when a new version fails to load
(https://opencode.ai/docs/plugins/, accessed 2026-12-18). For one operator, one channel is enough: the image deploy is
the rollout, and a first machine (the operator's) is the canary.

**F15. Two harness rules shape the install (medium: primary pages, reported; Claude part re-checked).** (a) Claude Code
loads plugins "at session start from `installed_plugins.json` and the cache without using the network"
(https://code.claude.com/docs/en/plugins/loading.md, accessed 2026-12-18), so a down route cannot stop a session. (b)
Codex runs a non-managed hook (including `$CODEX_HOME/hooks.json`) only after the user reviews and trusts "the exact hook
definition"; "New or changed hooks are marked for review and skipped until trusted", approved in `/hooks`
(https://learn.chatgpt.com/docs/hooks, accessed 2026-12-18). So the Codex hook definition must stay byte-stable across
updates (a fixed command to a fixed shim path), and the first install needs one approval. Managed Codex hooks avoid the
review but need `requirements.toml` under `/etc/codex` and scripts in a `managed_dir` (root), or Codex's configuration
server, whose auth is OAuth with PKCE and no helper command (`evidence/rollout-claude-codex.md`), which does not fit the
`client_credentials` helper.

### After the review

**F16. Claude Code can install the plugin from a local directory that the script has verified (high, re-checked).** A
marketplace can be a `directory` source (`path` = the folder that holds `.claude-plugin/marketplace.json`). With a
`directory` source "Claude Code has the marketplace's files", so plugin entries can be relative paths. "Without
auto-update, users receive your changes when they run `/plugin marketplace update <name>` in a session or `claude plugin
update <plugin>@<name>` in the shell" (https://code.claude.com/docs/en/plugins/marketplace-reference.md,
https://code.claude.com/docs/en/plugins/host-marketplace.md, accessed 2026-12-18; `evidence/recheck.md`). So
`install.sh` can unpack the signed bundle into a versioned folder and declare `current/claude-marketplace` as a
`directory` marketplace. The Claude plugin is then covered by the same signature as every other client. No helper runs
inside Claude Code and no network is needed at session start. Updates come from the script's refresh, which calls
`claude plugin update`. Whether Claude notices a changed directory by itself is UNCONFIRMED, and the plan does not
depend on it. Claude updates only when the computed version changes (F14), so the plugin version must include the
build serial.

**F17. Two server facts constrain the route (high, primary code).** (a) The admission check refuses any request whose
`content-type` is not JSON with `415`, in the `trusted-proxy` and loopback branches
(`packages/hooks/src/endpoint/admission.ts:48`, `:67`). A bodyless `GET` for an install file therefore needs the
identity check split from the content-type check. (b) CI publishes an image `main-<pipeline iid>` from every
default-branch pipeline (`.gitlab-ci.yml`, `publish:image`). So "only protected tags publish" holds only if the bundle
is signed before the image build on tags, and if only tag images are deployed. An untagged image carries an unsigned
bundle, and `install.sh` refuses it.

## Scoring (criteria fixed in `evidence/protocol.md`; 0, 1 or 2 per criterion)

E below is the amended option after the review (deviation 4).

| Criterion (weight) | A. Route as proposed | B. Native channels only | C. One package (npm or binary) | D. Dotfiles | E. Route, amended (below) |
| --- | --- | --- | --- | --- | --- |
| Coverage (3) | 2: one shim file covers every command-hook harness, one module per in-process harness (F7) | 1: a channel per harness; Cursor's is unknown; pi and OpenCode differ (F8) | 2: the package can write every config | 1: only machines with these dotfiles | 2 (F7) |
| Self-contained (3) | 2: one command, or one settings block for Claude | 1: one step per harness plus a GitLab credential (F8) | 1: needs registry auth and a runtime, then a step per harness | 0: a checkout and hand merges (F1) | 2: one bootstrap command, plus one Codex `/hooks` approval (F15) |
| Trust (3) | 1: the same server serves code and its pins; Claude's path is unsigned (F9) | 1: git and npm pins, but a second long-lived credential on every machine | 2: immutable registry versions, protected tags | 2: reviewed in git | 2: every client, Claude included, is installed only after a signature check with a key the server never holds; read-only baked files; eng set only (F9, F11, F16). Boundary: not a defence against a compromised CI |
| Updates and skew (2) | 1: Claude auto-update (the helper rule is unconfirmed live); others re-run by hand; skew unseen | 2: each native channel updates | 0: manual re-run; skew with the server | 0 | 2: a signed refresh from each harness's session start, at most daily, serial only goes up; skew logged (F10, F13). Needs plan item G11.8 before phase 21 |
| Failure (2) | 2: shim fails open; route down changes nothing installed | 2 | 2 | 2 | 2 (F11, F15) |
| Cost (2) | 1: a route, CI artifacts, a script | 1: several channels and stores | 1: a package, a registry, a script | 2: exists | 1: the same parts as A plus signing and a refresh, minus per-request rendering; about 3 weeks for one person (plan estimate) |
| Fit (2) | 2: same gateway, JWT and helper as MCP | 1: a second credential outside the gateway | 1: second credential; versions drift from the image | 1 | 2 |
| **Total (max 34)** | **27** | **21** | **23** | **19** | **32** |

E wins, and no option scores 0 on trust. E is A with the amendments below, so the answer to "is the route the right
shape" is yes, with conditions. The main change from the proposal is that Claude Code does not fetch its plugin from
the server. The script fetches it, verifies it, and hands it to Claude as a local marketplace.

## Options rejected and drawbacks

- **A as proposed (Claude through a URL marketplace).** Lost on trust and updates. Claude would run code that no
  signature covers, and its auto-update with a marketplace-level helper is not confirmed live (F4, F9). It is kept for
  a later managed fleet, where managed settings declare the marketplace and its helper.
- **B. Native channels only.** Lost on self-containment and fit. Codex, Gemini and pi install from git and OpenCode from
  npm, so each machine needs a GitLab credential besides the gateway JWT. The built artifacts would also have to live
  in git or a registry, apart from the image that serves the hooks (F8). Kept as a later option for Codex if its
  configuration server can use the gateway login (open question 2).
- **C. One package (bunx or a compiled binary).** Lost on updates and fit. Nothing tells the client that a new version
  exists, the versions drift from the server image, and registry access is a second credential. The compiled binary is
  109 MB per platform (F3).
- **D. Dotfiles.** Today's path. It is not self-contained and needs a checkout (F1). Dotfiles keep one role: they hold
  the public signing key and the bootstrap snippet.
- **`http` hooks instead of the shim.** Rejected: there is no helper, so a rotating JWT expires inside a session (F6).
  It would work only with a long-lived per-machine credential, which the gateway does not issue.
- **`mcp_tool` hooks through the MCP route.** Rejected for now. They skip SessionStart at launch, refuse PreToolUse on
  an unreadable answer, and need hooks-server to speak MCP, which phase 21 rules out ("do not port or redesign
  hooks-server") (F6).
- **A local relay daemon** (http hooks to a localhost process that adds the JWT). It would remove the per-hook process
  start (73 to 139 ms, F3) and work for any `http` hook, but it adds a daemon on every machine. Kept as a follow-up if
  the phase 21 stop rule (median hook time over 500 ms) fires.

**Drawbacks of E.**
- hooks-server gains a second job: serving files.
- The signing key in CI is a single point. A compromised repository or pipeline can sign anything (F9).
- Machines need Node 22 or later, or Bun. The script records the runtime's absolute path, because a harness's `PATH`
  can lack it.
- Every client changes only when the refresh runs, at most daily, or by hand.
- A fresh machine accepts any signed bundle that has not expired, so the manifest needs an expiry (F13).
- Codex needs one `/hooks` approval per machine (F15).

## Limits and threats to validity

- **External:** harness docs change monthly. Every harness claim holds for the docs as read on 2026-12-18. The Claude
  Code docs name features up to v2.1.348; the other harnesses state no version. `review_by` is set to three months.
- **Construct:** the shim timing is the fail-open path on one Linux x86_64 machine, three calls per runner. The time
  with a reachable gateway and a cold helper is UNMEASURED.
- **Reported, not verified:** Haiku subagents read OpenCode, Gemini CLI, pi, the signing tools and the update best
  practice. Cursor rests on search excerpts only. The claim that Codex marketplaces are git-only is an absence claim
  from partial pages.
- **Internal:** the scores are one architect's judgement against fixed criteria. An independent Sonnet review
  (`evidence/review-sonnet.md`) challenged the draft, and the scoring of E was redone after it (deviation 4). No second
  scorer repeated the table.
- **Untested live:** the whole Claude path (a directory marketplace and `claude plugin update` from a script), the
  Codex `/hooks` trust, and the OpenCode loader are taken from docs, not run. The plan's acceptance checks A1 to A7
  test them.
- **Reproducibility:** `scripts/measure-shim-bundle.sh <checkout> <out>` reruns the measurement. It last ran clean on
  2026-12-18 from the branch base `38f5eb2`.

## Recommendation

**Proceed with the server-hosted install route, amended (option E). Confidence: medium.**
- It is the only channel that reaches every harness with the credential each machine already has.
- Serving the clients from the server's own image keeps them in step with it.
- With every client behind one signature check, a compromised route or cluster cannot run code on the machines.
- Why medium and not high: the Claude and server findings are primary and re-checked, but the end-to-end Claude flow
  and the OpenCode loader have not run live. The Codex trust rule and the update practice are reported.

The amendments:

1. **One verified install for every harness, Claude included.**
   - `install.sh` fetches the signed manifest, verifies it, then downloads and checks every file.
   - It unpacks the Claude plugin into a versioned local folder and declares that folder as a `directory`
     marketplace in Claude's settings, with `enabledPlugins` (F16). No helper runs inside Claude.
   - The URL marketplace (F4) is a later option for a managed fleet.
2. **The shim ships as one bundled `.mjs`.** It is not a compiled binary and does not run from a checkout. A small
   `run-shim.sh` starts it with the runtime path recorded at install (F3, F5).
3. **Signed, static artifacts.**
   - CI builds them from the image's commit and signs them before the image build, on protected tags only. Only tag
     images are deployed. An unsigned bundle is refused (F9, F17).
   - The server serves them read-only with no templating. A bundle that does not match its manifest disables
     `/install` only, never `/hook`.
   - `GET /install/*` gets the identity check without the JSON content-type check (F17).
4. **Per-machine values stay local**, in a `client.env` written by the script: identity, helper path, hooks URL and
   runtime path. No token is in any artifact (F12).
5. **Close F2 first**: the header helper for the Codex hooks and for the OpenCode plugin.
6. **Only the eng hook set is served**, never `WorktreeCreate` or `WorktreeRemove` (F11).
7. **Version and refresh.**
   - The clients send their version, and the server logs skew as an allowlisted label (ADR 0004).
   - Each harness's session start triggers a signed refresh, at most daily. Its serial only goes up and the manifest
     expires (F10, F13).
   - The plugin version includes the serial, so Claude sees every build as new (F16).
   - The Codex hook definition stays byte-stable, so its one-time `/hooks` trust holds (F15).
8. **Gemini CLI, Cursor and pi wait** until a first user asks. The shim covers the command-hook harnesses with only a
   config writer each, but Cursor's docs could not be read and Gemini CLI is being replaced.

The build order, sizes and tests are in `docs/plans/g11-install-endpoint/plan.md`, which cites this study.

### Answers to the brief's questions

1. **Right shape?** Yes, as a mix. The route is the single source of the artifacts, and one verified install script
   puts them in place for every harness, Claude included, through each harness's own local mechanism. Native-only and
   package options need a second credential.
2. **Harnesses:** see the harness table above. All six can act on tool calls. Claude Code, Codex, Gemini CLI and
   Cursor have declarative hooks; OpenCode and pi do it through in-process plugin code. Cursor rests on secondary
   sources. Only Claude Code installs from an HTTPS URL with a helper.
3. **Trust:** F9, F16, F17. The bundle is signed with a key outside the server and verified before anything is
   installed. The files are read-only and baked into the image. Only protected tags are signed and deployed, and only
   the eng set is served. A compromised CI remains outside the boundary.
4. **Updates and skew:** F10, F13, F14. A signed, daily-at-most refresh from each harness's session start, with a
   serial that only goes up and an expiry. Rollback ships as a new serial. The version goes on the wire.
5. **`http` versus the shim:** F6. No harness refreshes a rotating JWT for a hook. The shim stays, or an in-process
   plugin that runs the helper itself.
6. **Per-machine:** F12. Identity, helper path, hooks URL, runtime path and harness detection. The JWT is minted and
   cached locally.
7. **Build order:** see the plan. Phase 21's local step becomes "run the verified bootstrap once per machine", with no
   checkout and no hand merge.

## Open questions and follow-ups

1. Does Claude Code pick up a new version in a `directory` marketplace only through `claude plugin update`, or by
   itself? What does it do with the installed copy when the update fails? Settles: plan acceptance checks A3 and A6.
2. Codex's configuration server takes OAuth with PKCE (reported). Could the gateway offer that flow for Authentik?
   Then Codex managed hooks could come from the route without the `/hooks` review. Settles: a probe.
3. Does OpenCode load a plugin file that dynamically imports a module by absolute path? It is not in the OpenCode
   docs. Settles: the G11.3 test against a real OpenCode, and acceptance check A1.
4. The JWT lifetime of the Authentik `client_credentials` token, which sets how often the helper runs (UNMEASURED).
5. Cursor's hooks contract from a primary page, before any Cursor work.
6. Whether an offline maintainer key should sign releases, to move a compromised CI inside the trust boundary (F9).
