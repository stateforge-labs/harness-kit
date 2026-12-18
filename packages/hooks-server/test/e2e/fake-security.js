#!/usr/bin/env bun
// A stand-in for macOS `security` for the login tests (used with HOOK_TEST_SEAMS=1 HOOK_KEYRING_TOOL=security): `-i` reads commands from
// stdin; add-generic-password, find-generic-password -w and delete-generic-password keep one file per account under $FAKE_KEYRING_DIR.
// Every argv is appended to $FAKE_SECURITY_ARGV_LOG, so a test can check that no secret was ever on a command line.
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.FAKE_KEYRING_DIR;
if (!dir) process.exit(2);
const argv = process.argv.slice(2);
if (process.env.FAKE_SECURITY_ARGV_LOG) fs.appendFileSync(process.env.FAKE_SECURITY_ARGV_LOG, `${JSON.stringify(argv)}\n`);

function tokens(line) {
  const out = [];
  let cur = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      cur ??= "";
      for (i++; i < line.length && line[i] !== '"'; i++) cur += line[i] === "\\" ? line[++i] : line[i];
    } else if (c === " ") {
      if (cur !== null) out.push(cur);
      cur = null;
    } else cur = (cur ?? "") + c;
  }
  if (cur !== null) out.push(cur);
  return out;
}
const file = (account) => path.join(dir, `sec_${Buffer.from(account).toString("hex")}`);
const flag = (args, name) => args[args.indexOf(name) + 1];

function run(args) {
  const [command, ...rest] = args;
  if (command === "add-generic-password") {
    if (rest.includes("-w")) return 3; // a secret on a command line: this stand-in refuses, as the tests do not want it
    fs.writeFileSync(file(flag(rest, "-a")), Buffer.from(flag(rest, "-X"), "hex"));
    return 0;
  }
  if (command === "find-generic-password") {
    const f = file(flag(rest, "-a"));
    if (!fs.existsSync(f)) return 44;
    process.stdout.write(`${fs.readFileSync(f, "utf8")}\n`);
    return 0;
  }
  if (command === "delete-generic-password") {
    fs.rmSync(file(flag(rest, "-a")), { force: true });
    return 0;
  }
  return 2;
}

if (argv[0] === "-i") {
  let status = 0;
  for (const line of fs.readFileSync(0, "utf8").split("\n")) if (line.trim() !== "") status = run(tokens(line.trim()));
  process.exit(status);
}
process.exit(run(argv));
