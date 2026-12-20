#!/usr/bin/env bash
# Runs `bun test` for a CI test job as a normal user, writes its junit report and fails on a skipped test that is not allowed.
#
#   ci/run-tests.sh <junit-report> <allowed-skips-file|none> [bun test arguments...]
#
# A job that runs as root (the default in the pod) creates the user ci-tester, hands it the checkout and runs the tests as that
# user: root can read a mode-000 directory and write a read-only file, so two tests skip as root. Run as another user, the script
# runs the tests as that user. The files stay sequential: no --parallel and no --concurrent.
set -euo pipefail

report=${1:?junit report path}
allowed=${2:?allowed-skips file, or none}
shift 2

root=$PWD
mkdir -p "$(dirname -- "$report")"
tester=ci-tester
status=0

if [ "$(id -u)" -eq 0 ]; then
  id -u "$tester" >/dev/null 2>&1 || useradd --create-home --shell /bin/bash "$tester"
  home=$(getent passwd "$tester" | cut -d: -f6)
  chown -R "$tester" "$root" "$home"
  run_as=(runuser -u "$tester" -- env "HOME=$home" "PATH=$PATH")
else
  run_as=(env)
fi

# --timeout is the suite's own per-test timeout (see `bun run test`); it is not changed here.
"${run_as[@]}" env BUN_OPTIONS=--conditions=stateforge-source bun test --timeout 30000 --reporter=junit "--reporter-outfile=$report" "$@" || status=$?

if [ -s "$report" ]; then
  bun ci/test-names.ts skips --allowed "$allowed" "$report" || status=$?
else
  echo "no junit report at $report" >&2
  status=1
fi
exit "$status"
