# minisign 2 test vectors (public data only)

These files are the public test vectors of `../../signature.ts`. They were made once with **minisign 2.0.1** (`minisign -v`,
2026-12-21) by `make-vectors.mjs` in this folder:

```
node apps/server/src/updates/fixtures/minisign2/make-vectors.mjs
```

The script makes three throwaway key pairs with `minisign -G -W -f -p <pub> -s <secret>` (SLH-DSA `vec-1` and `other`, Ed25519 `ed`
with `-E`) in `dist-release/vectors-tmp/` (git-ignored), signs with `minisign -S -s <secret> -m <file> -x <signature> [-t <comment>]`,
checks the four channel vectors with `minisign -V -q -p vec-1.pub -m <manifest> -x <signature>`, and **deletes the folder with
every secret key** when it ends, also on failure. Every call passes explicit `-p`, `-s` and `-x` paths; nothing under `~/.minisign`
is read or written. **These keys are trusted nowhere: no host, no release key list and no workflow knows them.** Re-running the script
makes new keys and new vectors (and new tests must follow).

Nothing here may be reformatted or have its line endings changed: the bytes are what was signed (`.gitattributes` marks the folder
`-text`, `biome.json` leaves it out).

| File | What |
|---|---|
| `vec-1.pub` | the SLH-DSA key the channel vectors are signed with |
| `neo-9.9.9-linux-amd64.*`, `neo-9.9.10-rc.1-…`, `neo-9.9.11-nightly.202612200300.gabc1234-…`, `neo-9.9.11-local.20261220120000.gabc1234-…` | one build per channel form: `.tar.gz` (a few bytes of text, **not an archive**), `.manifest.json` (valid `NeoReleaseManifest`, its `sha256` and `size` are those of the `.tar.gz`), `.manifest.json.minisig2` signed with `vec-1` and the exact trusted comment `neo-release format=1 channel=<c> version=<v> arch=amd64 file=<file>` |
| `variant-default-comment.manifest.json(.minisig2)` | the release manifest signed without `-t`: minisign's default comment `timestamp:…<TAB>file:…<TAB>hashed` |
| `variant-other-arch.manifest.json(.minisig2)` | the release manifest signed with the comment of `arch=arm64` |
| `other.pub`, `variant-other-key.manifest.json(.minisig2)` | a second SLH-DSA key and the release manifest signed by it (an unknown key to `vec-1`) |
| `ed.pub`, `variant-ed25519.manifest.json.minisig` | an Ed25519 key and an Ed25519 signature (neod must refuse both) |

Not included: upstream's own release key and signature (`jedisct1/minisign` 2.0.1) need the 366 kB release tarball as the signed
file. The cross-check against them is recorded in `.superpowers/sdd/oss/minisign2-format.md` (section 4).
