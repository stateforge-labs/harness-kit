# G11 install endpoint: signing options (documentation read)

Access date for every source: 2026-12-18. Method: WebFetch on primary docs only. Budget used: 9 of 10 tool calls.

## Sources read

- https://docs.sigstore.dev/cosign/signing/signing_with_blobs/ (cosign sign-blob)
- https://docs.sigstore.dev/cosign/verifying/verify/ (cosign verify and verify-blob)
- https://docs.sigstore.dev/cosign/signing/overview/ (cosign signing model)
- https://jedisct1.github.io/minisign/ (minisign project page)
- https://man.openbsd.org/ssh-keygen (ssh-keygen -Y sign and -Y verify)
- https://docs.npmjs.com/generating-provenance-statements (npm provenance)
- https://curl.se/docs/manpage.html (curl manual, first 100000 of 301245 characters read)

## Answers

### Q1 cosign sign-blob / verify-blob

- Key-pair signing is shown: `cosign sign-blob --key cosign.key --bundle bundle.sigstore.json README.md`. Source: https://docs.sigstore.dev/cosign/signing/signing_with_blobs/
- Key generation (`cosign generate-key-pair`) is not shown on that page; it points to a self-managed keys page instead. Source: same URL.
- Whether a key-pair signature can skip the transparency log (for example `--tlog-upload=false`) is UNCONFIRMED. The signing overview page covers only keyless signing and says "Signing events are logged in Rekor"; it does not mention key-pair signing or that flag. Source: https://docs.sigstore.dev/cosign/signing/overview/
- Keyless signing from GitLab CI is described only in general terms. The overview names "Microsoft, Google, and GitHub" as supported identity providers, and GitLab is not mentioned there. Source: https://docs.sigstore.dev/cosign/signing/overview/
- Verify shape for keyless blobs: `cosign verify-blob <file> --bundle artifact.sigstore.json --certificate-identity=name@example.com --certificate-oidc-issuer=https://accounts.example.com`. Source: https://docs.sigstore.dev/cosign/verifying/verify/
- The verify page names GitLab's issuer as https://gitlab.com. Self-managed GitLab as an OIDC issuer is UNCONFIRMED (not covered by the pages read). Key-pair `verify-blob` syntax is UNCONFIRMED: the page shows only the image form for `--key` and says the signature and certificate must be given for blobs, without the flag. Source: https://docs.sigstore.dev/cosign/verifying/verify/

### Q2 minisign

- Public key file: two lines. An untrusted comment, then a base64 blob with the algorithm tag, an 8-byte key ID and a 32-byte public key. Ed25519 keys start with `RW`. Source: https://jedisct1.github.io/minisign/
- Secret key is scrypt-encrypted by default; a password is optional and `-W` skips encryption. Source: https://jedisct1.github.io/minisign/
- Sign: `minisign -Sm myfile.txt` (add `-t 'comment'` for a trusted comment). Output is `<file>.minisig` for Ed25519 (`.minisig2` for SLH-DSA). Source: https://jedisct1.github.io/minisign/
- Verify: `minisign -Vm myfile.txt -p minisign.pub` or `-P <base64 key>`; `-x` sets the signature file. Source: https://jedisct1.github.io/minisign/
- Single static binary and size: UNCONFIRMED. The page calls it "portable, lightweight" and mentions a static build option (`-Dstatic` in Zig, `BUILD_STATIC_EXECUTABLES=1` in CMake) but gives no size and does not say the release binary is static. Source: https://jedisct1.github.io/minisign/

### Q3 OpenSSH ssh-keygen -Y

- Sign: `ssh-keygen -Y sign -f key_file -n namespace file ...`. Writes `<file>.sig` (stdout if input is stdin). Source: https://man.openbsd.org/ssh-keygen
- Verify: `ssh-keygen -Y verify -f allowed_signers_file -I signer_identity -n namespace -s signature_file`, with the message on stdin. Exit status zero means a valid signature from an authorized signer. Source: https://man.openbsd.org/ssh-keygen
- The `-n` namespace keeps signatures from being reused across uses; examples given are "file" and "email", and custom uses should use NAMESPACE@YOUR.DOMAIN. Source: https://man.openbsd.org/ssh-keygen
- allowed_signers lines: principals (USER@DOMAIN patterns), optional options such as `namespaces="..."`, key type, base64 key. Source: https://man.openbsd.org/ssh-keygen
- Verify requires the same namespace the signature was made under. Source: https://man.openbsd.org/ssh-keygen

### Q4 npm provenance

- Supported CI providers per the page: "Today this includes GitHub Actions and GitLab CI/CD." Builds must use a cloud-hosted runner. Source: https://docs.npmjs.com/generating-provenance-statements
- Self-managed GitLab: not mentioned; UNCONFIRMED. The cloud-hosted requirement suggests it may not qualify.
- Private registry: the page does not discuss it. Its examples publish to registry.npmjs.org. Private-registry support is UNCONFIRMED.
- Command: `npm publish --provenance --access public` (both CI examples). Provenance can also be set via `NPM_CONFIG_PROVENANCE`, `publishConfig`, or `.npmrc`. Source: https://docs.npmjs.com/generating-provenance-statements

### Q5 curl checksum and pinning

- curl has no checksum or integrity option. The options index lists no `--hash`, `--checksum` or `--integrity`. Its closest option, `--hostpubsha256`, checks the SSH server host key, not the downloaded file. Source: https://curl.se/docs/manpage.html
- The usual pattern (`sha256sum -c`) is UNCONFIRMED from a primary source: I did not fetch a coreutils or project page for it.

## Summary

- The only fully confirmed items are the command shapes for cosign key-pair signing and keyless verify, minisign sign/verify, `ssh-keygen -Y`, npm `--provenance`, and the absence of curl checksum options.
- Open items: whether cosign key-pair signing can skip the transparency log, self-managed GitLab support for cosign keyless and npm provenance, minisign's binary size and static linking, and the sha256sum pattern.
