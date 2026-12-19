# Bun 1.4.4 compile flags (pinned version: .gitlab-ci.yml image oven/bun:1.4.4)

Source: `bun build --help` of Bun 1.4.4 on this host, 2026-12-18 (the pinned version's own help text).
Web docs read: https://bun.com/docs/compiler/executables (accessed 2026-12-18; the page header shows v1.5.0, so the help text below is the authority for 1.4.4).

```text
      --compile                                   Generate a standalone Bun executable containing your bundled code. Implies --production
      --compile-exec-argv=<val>                   Prepend arguments to the standalone executable's execArgv
      --bytecode-order=<val>                      With --compile --bytecode: lay the bytecode out by order file(s) a run of the executable wrote (BUN_BYTECODE_ORDER_OUT); comma-separated or repeated, most important first
      --compile-jit-policy=<val>                  JIT tier-up threshold scale the executable starts with (default 1 = normal; see Bun.unsafe.setJITPolicy)
      --compile-autoload-dotenv                   Enable autoloading of .env files in standalone executable (default: true)
      --no-compile-autoload-dotenv                Disable autoloading of .env files in standalone executable
      --compile-autoload-bunfig                   Enable autoloading of bunfig.toml in standalone executable (default: true)
      --no-compile-autoload-bunfig                Disable autoloading of bunfig.toml in standalone executable
      --compile-autoload-tsconfig                 Enable autoloading of tsconfig.json at runtime in standalone executable (default: false)
      --no-compile-autoload-tsconfig              Disable autoloading of tsconfig.json at runtime in standalone executable
      --compile-autoload-package-json             Enable autoloading of package.json at runtime in standalone executable (default: false)
      --no-compile-autoload-package-json          Disable autoloading of package.json at runtime in standalone executable
      --compile-executable-path=<val>             Path to a Bun executable to use for cross-compilation instead of downloading
      --asset=<val>                               Embed a file or directory into the compiled executable, preserving its relative path (requires --compile)
      --bytecode                                  Use a bytecode cache
      --bytecode-depth=<val>                      How many levels of nested functions to compile to bytecode ahead of time. Defaults to all
      --no-optimize-bytecode                      With --bytecode: skip the build-time bytecode optimization passes
      --target=<val>                              The intended execution environment for the bundle. "browser", "bun" or "node"
      --format=<val>                              Specifies the module format to build to. "esm", "cjs" and "iife" are supported. Defaults to "esm", or "cjs" with --bytecode.
      --no-split-require                          With --splitting and --target bun: keep a require()'d ESM file in the calling chunk instead of emitting a chunk loaded at the call
      --no-module-preload                         With --splitting and --target browser: don't emit  for the chunks an entry or import() loads
      --asset-naming=<val>                        Customize asset filenames. Defaults to "[name]-[hash].[ext]"
      --react-compiler                            Enable the React Compiler optimizing transform
      --emit-dce-annotations                      Re-emit DCE annotations in bundles. Enabled by default unless --minify-whitespace is passed.
      --minify                                    Enable all minification flags
      --minify-syntax                             Minify syntax and inline data
      --minify-whitespace                         Minify whitespace
      --minify-identifiers                        Minify identifiers
      --keep-names                                Preserve original function and class names when minifying
      --windows-hide-console                      When using --compile targeting Windows, prevent a Command prompt from opening alongside the executable
      --windows-icon=<val>                        When using --compile targeting Windows, assign an executable icon
      --windows-title=<val>                       When using --compile targeting Windows, set the executable product name
      --windows-publisher=<val>                   When using --compile targeting Windows, set the executable company name
      --windows-version=<val>                     When using --compile targeting Windows, set the executable version (e.g. 1.2.3.4)
      --windows-description=<val>                 When using --compile targeting Windows, set the executable description
      --windows-copyright=<val>                   When using --compile targeting Windows, set the executable copyright
  bun build --minify --splitting --outdir=out ./index.jsx ./lib/worker.ts
  bun build --target=bun --outfile=server.js ./server.ts
  bun build --compile --outfile=my-app ./cli.ts
```

Cross targets built on this host with --target: bun-linux-x64 (native), bun-linux-arm64, bun-darwin-arm64, bun-darwin-x64 (all four built without error; the darwin and arm64 binaries were not run here).
