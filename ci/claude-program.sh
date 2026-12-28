#!/usr/bin/env bash
# Fetches the Claude Code program that the SDK brings as an optional package, checks it and prints the path of the program.
#
#   ci/claude-program.sh <directory>
#
# The lock file has no platform package of the SDK, so that no other job fetches some 300 MB: the version and the checksum stand
# here. The checksum is the registry's dist.integrity of that version without its "sha512-"; move both with CLAUDE_SDK_VERSION
# (tools/ci-claude-program.test.ts compares the version). CLAUDE_PROGRAM_REGISTRY names another registry, which the test uses.
set -euo pipefail

version=0.3.358
sha512=bZfCx2UTYBeCTNt/gPRSK+GnlHvqzbtgl0JYMsrWOh5cV71doO4Gg/cC4Qzf3cv+Jzj7Hjg5H4IG/3juMfnGXA==
package=claude-agent-sdk-linux-x64
registry=${CLAUDE_PROGRAM_REGISTRY:-https://registry.npmjs.org}

directory=${1:?directory to fetch into}
mkdir -p "$directory"
directory=$(cd "$directory" && pwd)
archive="$directory/$package-$version.tgz"

curl --fail --silent --show-error --location --output "$archive" "$registry/@anthropic-ai/$package/-/$package-$version.tgz"
got=$(openssl dgst -sha512 -binary "$archive" | base64 | tr -d '\n')
if [ "$got" != "$sha512" ]; then
  echo "checksum of $package $version is not the one written in $0: got sha512-$got" >&2
  exit 1
fi
tar -xzf "$archive" -C "$directory" package/claude
rm "$archive"
chmod +x "$directory/package/claude"
echo "$directory/package/claude"
