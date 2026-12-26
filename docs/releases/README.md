# Release notes

Which file the release workflow takes for a tag:

| Tag | Notes |
|---|---|
| a release, `vX.Y.Z` | `docs/releases/X.Y.Z.md`. The workflow refuses the tag without it |
| a beta, `vX.Y.Z-beta.N` (also `-rc.N`, `-alpha.N`) | `docs/releases/X.Y.Z-beta.N.md` (the full version) when it exists, else `docs/releases/X.Y.Z.md`, else the generated line "Pre-release of X.Y.Z from <commit>". Without its own file the run shows a warning with the missing path; it does not fail |
| a nightly | neither: a generated plain-text list of the commit subjects since the previous nightly |

Give each beta its own file and write in it what is new since the beta before it: someone who updates over several versions sees
the notes of each of them. `security` and `minFrom` (see below) may stay in `X.Y.Z.md`: a key that the beta's own front matter
does not hold is taken from there, one that it holds wins, and the step "Write the manifest" prints which file gave which
value.

The file is Markdown. It becomes the `notes` field of the signed manifest, so it is shown in neod's update screen, signed, and the
same text is the description of the GitHub release (nothing to edit there afterwards). It may be at most 16 KiB (16384 bytes,
without the front matter); a longer one stops the build. Of a skipped version the update screen shows at most 8 KiB. Write what
changed for the person who runs the panel, not a commit list.

## Front matter

The file may start with a front matter block. It may hold **only** these two keys; anything else is refused when the manifest is
made.

```
---
security: false
minFrom: 1.0.0
---

## What is new

...
```

| Key | Values | Default | Meaning |
|---|---|---|---|
| `security` | `true` or `false` | `false` | the release fixes a security problem; neod marks the update as one |
| `minFrom` | a plain `X.Y.Z` (no pre-release part) | `0.0.0` | the lowest version that may update straight to this release; a host below it must update in two steps (`0.0.0` means no floor) |

The block is the first thing in the file: `---` on the first line, the two keys, `---` on a line of its own. The text after it is the
note.
