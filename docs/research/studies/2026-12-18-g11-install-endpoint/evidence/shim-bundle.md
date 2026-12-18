# Measurement: can the shim and the plugin ship as standalone files?

Measured 2026-12-18 on the architect's machine (Linux x86_64, bun 1.4.4, node v26.13.1), from the branch base `38f5eb2`,
with `scripts/measure-shim-bundle.sh` (built into a scratch directory; no repository file changed). One run of three calls
per runner: indicative, not a benchmark.

| Artifact | Command | Size | sha256 (this build) |
| --- | --- | --- | --- |
| Shim, one ESM file for Node or Bun | `bun build hook-shim.ts --target=node --format=esm --minify` | 12,182 bytes (12 modules, no `node_modules` needed) | `3eb456dc…bfbd64` |
| OpenCode plugin, one file (what the installer writes today) | `bun build plugin.ts --target=bun --format=esm` | 10,149 bytes | `7fa43bec…18e081` |
| Shim, one compiled executable (Bun runtime inside) | `bun build hook-shim.ts --compile --minify` | 109,136,048 bytes | `0d28fccc…10029` |

Fail-open path (server port closed, `HOOK_SHIM_TIMEOUT_MS=2000`): every call printed `{}`.

| Runner | Wall time per call (3 calls) |
| --- | --- |
| `node hook-shim.mjs` | 135, 128, 139 ms |
| `bun hook-shim.mjs` | 77, 75, 73 ms |
| compiled executable | 42, 45, 41 ms |

What this shows: the shim needs no repository checkout once bundled; it needs only a JavaScript runtime (Node >= 22 or
Bun) on the machine, or 109 MB per platform as a compiled executable. Not measured: the time with a reachable server, the
header helper and its cache; other platforms (macOS, arm64).
