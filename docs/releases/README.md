# Release notes

One file per release or pre-release target: `docs/releases/<X.Y.Z>.md`. The release workflow refuses a `vX.Y.Z` tag without it.
A beta (`vX.Y.Z-beta.N`, `-rc.N`, `-alpha.N`) uses the file of its `X.Y.Z` when it exists; otherwise the workflow writes the note
"Pre-release of X.Y.Z from <commit>". Nightlies get a generated plain-text list of the commit subjects since the previous nightly.

The file is Markdown. It becomes the `notes` field of the signed manifest, so it is shown in neod's update screen, signed, and may
be at most 16 KiB. Write what changed for the person who runs the panel, not a commit list.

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
