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
the same image that answers the hooks. You log in with Authentik once, on the machine; after that the hooks use a local agent that holds
your token, and nothing (no helper, no identity, no token) is written to the installed files. The design is in
[ADR 0007](docs/decisions/0007-one-authentik-login-per-person-a-local-agent-holds-the-token.md), and the bundle in
[ADR 0006](docs/decisions/0006-the-server-distributes-its-own-clients-signed-and-authentik-authenticates-every-caller.md).

**Log in once.** The bootstrap does the first login itself: it prints a verification URL and a code, you approve in a browser on any
device, and it continues. You do not run a helper and you do not copy a token. Later, when the login has expired (the refresh token lasts
30 days), a hook says `harness-hooks: not logged in; run 'harness-hooks login'` once per session, and that command logs you in again:

```sh
harness-hooks login            # device flow: prints a URL and a code
harness-hooks login --browser  # authorization code with PKCE; opens a local callback on 127.0.0.1
harness-hooks status           # logged in as <user>, token valid for <n> min; exit 1 when not logged in
harness-hooks logout           # deletes the stored refresh token and stops the agent
```

Until you log in the hooks do nothing and never block a session. The access token is held in memory by the agent; the refresh token is in
the OS keyring when one works, and otherwise in a file that only you can read (`$XDG_CONFIG_HOME/harness-hooks/refresh-token`, mode 0600).

The bootstrap does these steps in order, and nothing from the server is run before steps 3 and 4 pass:

1. Log in with the device flow (`harness-hooks login`), if there is no login yet.
2. Fetch `manifest.json` and `manifest.json.sig` from the server's install path, with the access token.
3. Verify the signature against the pinned `allowed_signers`.
4. Fetch `install.sh` and check its sha256 against the manifest.
5. Run `install.sh --login-file <file>`, which installs and wires each harness it finds, and stores the first login with the agent.

The snippet is [`docs/install-bootstrap.sh`](docs/install-bootstrap.sh). Copy it into your dotfiles and run it with the gateway's hooks
URL and the Authentik issuer. Everything after those two arguments goes to `install.sh`:

```sh
sh install-bootstrap.sh https://<gateway>/hooks --issuer https://<authentik>/application/o/mcp-gateway/           # log in; verify and print the plan; writes nothing
sh install-bootstrap.sh https://<gateway>/hooks --issuer https://<authentik>/application/o/mcp-gateway/ --apply   # install and wire each harness it finds
```

It reads one optional environment variable: `ALLOWED` (the `allowed_signers` file, default `~/.config/harness-hooks/allowed_signers`). The
URL must be `https`, except `http` for `127.0.0.1` and `localhost`. The login response is held in a private temporary directory only until
`install.sh` has stored it, and nothing is left behind.

After the first install, `install.sh` is also at `~/.local/share/harness-hooks/current/install.sh`. Its flags:

| Flag | What it does |
| --- | --- |
| `--url <https base>` | The gateway's hooks URL (required for an install). `https` only, except loopback. Redirects are never followed. |
| `--issuer <url>` | The Authentik issuer, ending in `/` (for example `https://<authentik>/application/o/mcp-gateway/`). Required. Written to `client.env` as `HOOK_AUTH_ISSUER`. |
| `--client-id <id>` | The OAuth client id. Default `mcp-gateway`. Written to `client.env`. |
| `--login-file <file>` | Store a login from a 0600 file with `{"access_token","refresh_token","expires_in"}`, then delete the file (the bootstrap uses this). |
| `--harness claude,codex,opencode` | Wire only these harnesses. Default: the ones found on `PATH`. |
| `--allowed-signers <file>` | The pinned public key file. Default `~/.config/harness-hooks/allowed_signers`. The path used is recorded, and `--refresh`, `--check` and `--rollback` use it. |
| `--apply` | Do it. Without it the script verifies the manifest and prints what it would do. |
| `--check` | Compare the installed files with the signed manifest, report a missing runtime and Claude's plugin version. Exits non-zero on a difference. |
| `--refresh` | Fetch, verify and install a newer signed bundle (`--apply --quiet` is what the daily refresh runs). Reads `HOOK_URL` and `HOOK_AUTH_ISSUER` from `client.env`, and gets its token from the agent. |
| `--rollback` | Point `current` back at the previous version (verified first). Add `--apply` to do it. |
| `--allow-downgrade` | Accept a manifest with a lower serial than the installed one. Command line only; a refresh never does. |
| `--claude-config-dir <dir>` | Merge the Claude marketplace keys into `<dir>/settings.json`. Without it the block is printed, not written. |
| `--quiet` | Print nothing but errors. |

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
access, and a valid signature without a JWT gets `401` at the gateway. The hooks-server to OHS leg has no login: hooks-server forwards the
person's identity (the headers the gateway wrote) with the plain caller name `x-eng-internal-caller: hooks-server`, and sends no token, no
`authorization` header and no static secret; `HOOK_POLICY_TOKEN` is refused at start. Details: [ADR 0006](docs/decisions/0006-the-server-distributes-its-own-clients-signed-and-authentik-authenticates-every-caller.md).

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
