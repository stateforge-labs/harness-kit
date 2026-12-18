# harness-kit

Hook events from Claude Code, Codex and OpenCode in one neutral form, with a middleware pipeline, a local hook server and the
installers that connect each harness to it.

| Package | What it ships | Runtime |
| --- | --- | --- |
| [`@stateforge-labs/harness-hooks`](packages/hooks/README.md) | Library: neutral events and replies, per-harness decode and encode, the middleware pipeline, the command shim and the OpenCode plugin | Node 22 or later (`dist/`), or Bun (sources) |
| [`@stateforge-labs/harness-hooks-server`](packages/hooks-server/README.md) | HTTP hook server (`POST /hook/<harness>`) and the installer that connects each harness to it | Bun 1.4.4 |

Install the library from npm with `npm install @stateforge-labs/harness-hooks`. The server package is not published to npm; run it from the repository.

## Install

```sh
npm install @stateforge-labs/harness-hooks
```

## Requirements

- Bun 1.4.4 for development (pinned in [`mise.toml`](mise.toml)) and for `harness-hooks-server`.
- Node 22 or later to run the built `harness-hooks` package from `dist/`.

## Quick start

Clone the repository, then install and run the test suite:

```sh
mise install
bun install
bun run test
```

Use the library in code. This example feeds a captured Claude Code `PreToolUse` payload through the default pipeline:

```ts
import { adapters, defaultPipeline, handle } from "@stateforge-labs/harness-hooks";
import { readFileSync } from "node:fs";

const payload = JSON.parse(readFileSync("packages/hooks/fixtures/claude/PreToolUse/02-bash.json", "utf8"));
const { body } = await handle(adapters.get("claude")!, payload, defaultPipeline());
console.log(JSON.stringify(body));
```

Expected output, because the default pipeline adds no context and no decision to this event:

```text
{}
```

Start the hook server on loopback and send it the same payload:

```sh
bun --filter @stateforge-labs/harness-hooks-server start
curl -s -X POST -H 'content-type: application/json' \
  --data-binary @packages/hooks/fixtures/claude/PreToolUse/02-bash.json \
  http://127.0.0.1:8787/hook/claude
```

Expected output:

```text
{}
```

The server prints `harness-hooks listening on 127.0.0.1:8787` when it starts. The configuration and the installers are in the
[server README](packages/hooks-server/README.md).

## Install the hook clients from the server

A machine with no checkout gets the eng hook set for Claude Code, Codex and OpenCode from one bootstrap command. The clients come from
the same image that answers the hooks, and the command uses the gateway login the machine already has for MCP. The design is in
[ADR 0006](docs/decisions/0006-the-server-distributes-its-own-clients-signed-and-authentik-authenticates-every-caller.md).

The bootstrap does these steps in order, and nothing is run before step 3 passes:

1. Run the header helper (`mcp-gateway-headers <identity>` by default) to get the gateway's JWT.
2. Fetch `manifest.json` and `manifest.json.sig` from the server's install path.
3. Verify the signature against the pinned `allowed_signers`.
4. Fetch `install.sh` and check its sha256 against the manifest.
5. Run `install.sh`, which installs and wires each harness it finds.

The snippet is a placeholder until the installer lands (plan G11.6). It goes in dotfiles, not in this file:

```sh
# PLACEHOLDER: the final bootstrap snippet (about 10 lines) is written with the installer (plan G11.6).
# It does the five steps above and nothing else.
HOOK_URL=https://<gateway>/hooks   # placeholder: the gateway's hooks base URL
IDENTITY=<identity>                # placeholder: the identity the header helper takes
# <steps 1 to 5, see the list above>
sh install.sh --url "$HOOK_URL" --identity "$IDENTITY" --apply
```

The installer's own reference (every flag, `--check`, `--refresh`, `--rollback`) is in the installer docs, which are written with plan G11.6.
Until then the list above is the whole contract.

**Requirements on the machine:** `curl`, `ssh-keygen`, and Node 22 or later or Bun. The installer stops before it writes anything and says
which one is missing. Codex needs one approval in `/hooks` per machine, after the first install.

**`allowed_signers`.** The installer checks signatures against `~/.config/harness-hooks/allowed_signers` (override with `--allowed-signers`).
It holds one public-key line for the release principal:

```text
harness-hooks-release namespaces="harness-hooks-install" ssh-ed25519 <public key>
```

The file is a public key, not a credential. Keep it in dotfiles next to the bootstrap snippet.

**Key rotation.** A refresh cannot change `allowed_signers`, so a rotation is done by hand. Put the old and the new key in dotfiles, both
for the same principal, each with `valid-after` and `valid-before` options. Once every machine has the new line, release a bundle signed
with the new key, and then remove the old line from dotfiles.

**Rollback.** Either release the old code as a new tag, which gets a higher serial, so every machine moves forward to it; or run
`install.sh --rollback` on one machine to restore the previous version. Serials only go up on the server, so a rollback on the server
is a new release.

**Claude Code settings.** `install.sh` never writes `~/.claude/settings.json` by default. It prints the `extraKnownMarketplaces` and
`enabledPlugins` JSON for you to put in your dotfiles. It writes Claude settings only with `--claude-config-dir <dir>`, and then only into
`<dir>/settings.json` when that file is absent or a regular file without those keys. A symlinked settings file is never touched.

**Trust boundary.** The signature proves that a bundle came from the release pipeline unchanged. It guards against a compromised server,
cluster or registry, because the route is read-only and the key is held outside the server. It does **not** guard against a compromised
repository or CI pipeline, which can sign any client. The gateway's JWT check is the only authentication. The signature never grants
access, and a valid signature without a JWT gets `401` at the gateway. Details: [ADR 0006](docs/decisions/0006-the-server-distributes-its-own-clients-signed-and-authentik-authenticates-every-caller.md).

**Developer install.** From a checkout, `packages/hooks-server/scripts/install.ts claude|codex|opencode` still wires the three harnesses
to a loopback or socket server. It is the developer install, not the route to a machine without a checkout. The
[server README](packages/hooks-server/README.md) has its flags.

## Documentation

- [Architecture](docs/architecture.md): request path, middleware order, log and shutdown behaviour, configuration.
- [Decisions](docs/decisions/): architecture decision records, from the first (library layers) to the install bundle and Authentik.
- [Library README](packages/hooks/README.md) and [server README](packages/hooks-server/README.md): exports, installers, environment variables.

## Contributing, security and support

- [CONTRIBUTING.md](CONTRIBUTING.md): development setup, scripts, layout and how changes are reviewed.
- [SECURITY.md](SECURITY.md): how to report a vulnerability. Do not open a public issue for one.
- [SUPPORT.md](SUPPORT.md): where to ask questions and report bugs.
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md): expected behaviour in project spaces.
- [CHANGELOG.md](CHANGELOG.md): what changed in each release.

## License

MIT. See [LICENSE](LICENSE).
