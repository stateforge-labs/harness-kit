# Best practice: self-hosted client updates (evidence)

Access date for every source: 2026-12-18.

## Sources read

- TUF specification: https://theupdateframework.github.io/specification/latest/
- Chrome self-hosting extensions: https://developer.chrome.com/docs/extensions/how-to/distribute/host-extensions
- Chrome Enterprise support overview (did not answer Q2): https://support.google.com/chrome/a/answer/9296680
- rustup install script: https://raw.githubusercontent.com/rust-lang/rustup/master/rustup-init.sh
- Deno install docs: https://docs.deno.com/runtime/getting_started/installation/
- Microsoft Edge update policy reference: https://learn.microsoft.com/en-us/deployedge/microsoft-edge-update-policies
- OpenCode plugins docs: https://opencode.ai/docs/plugins/
- Cosign sign-blob docs: https://docs.sigstore.dev/cosign/signing/signing_with_blobs/
- Cosign verify docs: https://docs.sigstore.dev/cosign/verifying/verify/

## Answers

### Q1 TUF attacks and minimum advice
- Named attacks (all from the TUF spec, https://theupdateframework.github.io/specification/latest/):
  - Arbitrary installation: an attacker cannot supply files the client did not request.
  - Endless data: an attacker cannot force huge downloads.
  - Extraneous dependencies: an attacker cannot make clients install unintended dependencies.
  - Fast-forward: an attacker cannot inflate version numbers to block later updates.
  - Indefinite freeze: an attacker cannot keep serving stale metadata unnoticed.
  - Malicious mirrors: a bad mirror cannot block updates from good mirrors.
  - Mix-and-match: an attacker cannot combine metadata files that never existed together.
  - Rollback: an attacker cannot make clients install software older than what they already know.
  - Key compromise: compromising one key, or fewer than a threshold, cannot compromise clients.
  - Wrong software: an attacker cannot substitute a file the client did not want.
  - Denial of service: not preventable; the framework must detect that a client cannot update.
- Separate keys: root keys "should be kept offline"; online keys must not be used for roles that clients trust for installable files (timestamp and mirrors are the exceptions). Source: the spec above.
- Expiry: "Clients MUST NOT trust an expired file." Timestamp metadata is re-signed frequently. Source: the spec above.
- Versions only go up: "Clients MUST NOT replace a metadata file with a version number less than the one currently trusted." Source: the spec above.

### Q2 Chrome self-hosted update manifest
- The manifest needs `update_url` pointing to an XML update manifest; if it lists a newer version, "the browser downloads and installs the new version." `codebase` gives the .crx HTTPS URL; `version` is compared; `appid` is the extension ID. Source: https://developer.chrome.com/docs/extensions/how-to/distribute/host-extensions
- Check frequency: "Every few hours, the browser checks installed extensions for an update URL." Source: same URL.
- Signing: the new .crx "must be signed with the same private key as the currently installed version." The extension ID is "generated based on a hash of the public key." Source: same URL. CRX3 is not mentioned on that page.
- Downgrade: UNCONFIRMED. The page only describes installing a newer advertised version, which implies but does not state that an older version is ignored. The support overview URL did not answer this question.

### Q3 Install scripts and checksums
- rustup-init.sh does not verify a checksum or signature. It checks that the file is executable, then runs it. The only integrity protection is HTTPS (TLS 1.2 with strong ciphers). Source: https://raw.githubusercontent.com/rust-lang/rustup/master/rustup-init.sh
- Download URL pattern: `${RUSTUP_UPDATE_ROOT}/dist/${_arch}/rustup-init${_ext}`, with the default root `https://static.rust-lang.org/rustup`. Source: same URL.
- Deno: the documented `curl -fsSL https://deno.land/install.sh | sh` gives no checksum or signature step on the page. Deno does say that "Each asset has a matching `.sha256sum` file for verifying the download," but only for manual downloads. Source: https://docs.deno.com/runtime/getting_started/installation/

### Q4 Pinning and rollback for a client group
- Microsoft Edge Update, policy `TargetVersionPrefix` ("Target version override", Edge Update 1.3.119.43 and later). The value is a specific version, for example 83.0.499.12. With auto-update on, Edge updates to that version. A device on a newer version "remains on the newer version and not downgrade[s]." Source: https://learn.microsoft.com/en-us/deployedge/microsoft-edge-update-policies
- Policy `RollbackToTargetVersion` ("Roll back to Target version", Edge Update 1.3.133.3 and later). It has no effect unless `TargetVersionPrefix` is set and the update policy override is on. With it enabled, installs above the target are rolled back. Source: same URL.

### Q5 Fail-safe: previous version keeps running
- OpenCode: "If the new version fails to load, the previous one keeps running and stays installed." This applies to auto-updating specs such as `name@latest` or a range. Exact npm versions and commit hashes are pinned and do not update. Checks run on startup and every 24 hours. Source: https://opencode.ai/docs/plugins/
- Second primary source: UNCONFIRMED. The Edge page does not state fallback-on-failure behaviour.

### Q6 Signed release artifacts that users verify
- Sigstore cosign documents keyless and key-based `sign-blob` with `--bundle`. Source: https://docs.sigstore.dev/cosign/signing/signing_with_blobs/
- Verification command, from the cosign verify docs: `cosign verify-blob <file> --bundle artifact.sigstore.json --certificate-identity=name@example.com --certificate-oidc-issuer=https://accounts.example.com`. Source: https://docs.sigstore.dev/cosign/verifying/verify/
- The cosign pages are a tool's own docs, not one CLI's release process. Which real CLI project publishes this way is UNCONFIRMED from this run.

## Practices list

- Verify a signature or checksum before running anything downloaded; HTTPS alone is not integrity. Source: https://raw.githubusercontent.com/rust-lang/rustup/master/rustup-init.sh (contrast) and https://docs.deno.com/runtime/getting_started/installation/
- Keep the signing key separate from the server; keep root keys offline. Source: https://theupdateframework.github.io/specification/latest/
- Use expiring metadata and re-sign it often. Source: https://theupdateframework.github.io/specification/latest/
- Reject any version lower than the one already trusted (anti-rollback). Source: https://theupdateframework.github.io/specification/latest/
- Sign each update with the same key as the installed one, and derive identity from the key. Source: https://developer.chrome.com/docs/extensions/how-to/distribute/host-extensions
- Check for updates on a fixed short interval (Chrome: every few hours; OpenCode: startup and every 24 h). Sources: same as above, plus https://opencode.ai/docs/plugins/
- Pin exact versions for a client group, and roll back only by explicit policy. Source: https://learn.microsoft.com/en-us/deployedge/microsoft-edge-update-policies
- Keep the previous version running when an update fails to load. Source: https://opencode.ai/docs/plugins/
- Sign artifacts (keyless or key-based) and verify the bundle before run. Source: https://docs.sigstore.dev/cosign/verifying/verify/
