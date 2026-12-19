#!/bin/sh
cd /home/coder/Projects/homelab/harness-kit.worktrees/g12-int
/home/coder/.local/share/mise/installs/bun/1.4.4/bin/bun build packages/hooks-server/src/server.ts --compile --bytecode --format esm --minify --conditions stateforge-source --no-compile-autoload-dotenv --no-compile-autoload-bunfig --outfile $1
