# Publish export

The private development repository keeps some material that the public repository must not carry: design mocks, specs and
plans, personal runbooks, agent and editor settings. `scripts/publish-export.mjs` writes a clean copy of the tracked tree into
an empty directory. It is the only supported way to produce the public tree.

```sh
node scripts/publish-export.mjs --check           # dry run: what would be exported, how many leak hits; writes nothing
node scripts/publish-export.mjs /path/to/empty    # the export
```

## What it does

1. Refuses a dirty working tree (the export copies what `git ls-files` lists, so the tree must equal HEAD) and a target that is
   not empty.
2. Drops every tracked path that matches `publish/deny.txt`. **Deny is final**: `publish/allow.txt` cannot bring a denied path
   back. A tracked path that no line of `allow.txt` matches is left out as well. A tracked symlink or submodule stops the export.
3. Copies the rest, keeping the executable bit.
4. Verifies the copy (nothing denied is in it), then scans it for leaks. Any hit fails the export, the target is emptied again and
   the hits are printed as `file:line <hit: pattern N>`. The matched text is never printed.
5. Writes the manifest (source commit, file count, denied count, files that mention left-out paths) **next to** the target, as
   `<target>-EXPORT-MANIFEST.txt`, never into it: it names a private commit and would end up in the first public commit.

It never runs a git write command, `git init`, `git push`, `gh`, or anything that uses the network. After a good export the owner
runs `git init` in the target and publishes by hand, as described below.

## The first commit

A public push cannot be taken back, and a commit carries a name and an e-mail address. Do this in the export's own repository,
never in a clone of the private one, and never push from an old clone:

```sh
cd /path/to/export
git init -b main
git config user.name "<the public name>"
git config user.email "<id>+<login>@users.noreply.github.com"   # the GitHub noreply address, not a private one
git add -A
git status --short | grep -i manifest                           # must print nothing
git commit -m "chore: first public commit"
git log --format=fuller                                          # author and committer: only the name and the noreply address
```

The settings are made with `git config` without `--global`, so they only apply to this repository. Check `git log --format=fuller`
again before the first `git push`; if a name or address is wrong, delete the `.git` folder and start again, so that no object
with the wrong identity can be pushed. Publish by adding the remote to this repository and pushing from it.

When the repository is public, switch on private vulnerability reporting in its settings (Settings > Code security): the README (section on security)
points reporters to it.

## The leak scan

Every file path and every line of every text file is checked against:

| #        | Pattern                                                           |
| -------- | ----------------------------------------------------------------- |
| 1        | a private key PEM header                                          |
| 2        | an Anthropic API key shape (`sk-ant-` followed by a key body)     |
| 3        | a macOS home directory other than the neutral one (`/Users/user`) |
| 4        | a `*.ts.net` name other than `example-tailnet.ts.net`             |
| 5        | a link into the private docs directory                            |
| 6        | a GitHub, AWS or Slack token shape                                |
| 7        | a public IPv4 address (see below)                                 |
| 8        | a public IPv6 address (see below)                                 |
| 9 and up | one line each of `publish/personal-patterns.local.txt`            |

File names that look like secrets (`.env`, `*.pem`, `*.key`, `id_ed25519`, ...) fail the export too.

Binary files are scanned as bytes (also as UTF-16 in both alignments) against patterns 1 to 6 and the personal patterns (a name inside an icon, a font subset or a
Windows resource is found; compressed content is not unpacked, a documented limit of the scan); a hit prints `file <hit: pattern N in the bytes of a binary file>`. Patterns 7 and 8 are for text only.

Private IPv4 addresses and Linux home folders are not generic patterns: the tests use such values as plain examples
(`10.0.0.5`, paths under `/home/someone`), and none of them is anybody's. What belongs to the owner is
caught by the personal patterns.

### Public IPv4 and IPv6 addresses (patterns 7 and 8)

A dotted quad that is public fails the export: not private, loopback, link-local, shared (`100.64.0.0/10`), reserved or
multicast, and not in the documentation ranges (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`). Use a documentation
address in tests, fixtures and docs. A short reviewed list, `ALLOWED_PUBLIC_IPV4` in `scripts/publish-export.mjs`, lets through
public resolvers, addresses of well-known services that tests use as "somebody else's address" and the edges just outside a
private range that a range check needs. It holds single addresses, never a provider's range (a rented server of the owner would
hide in it). Adding a line is a review decision.

Only a few things before a quad make it a version number and not an address: a product name and a slash (`Chrome/130.0.0.0`),
the word `version`, `^`, `~` and the comparison signs (`>=`, `<=`, `==`), and `name@` in a package file (`package.json`, a lock
file). A letter right before the digits (`v1.2.3.4`), an octet above 255, a leading zero and a longer dotted number are not
addresses either. Every other shape of a capture, a log or a config is an address: after `=`, `>`, `:`, `@`, `-` or `_`
(`ip=`, `PUBLIC_IP=`, `dst=`, a YAML list item, `->`, `<td>`, `root@`, `postgres://u:p@`), in front of `_old`, with dashes instead of
dots (a reverse-DNS name), and as four numbers in brackets on a line that speaks of an address, a host, a peer or the like. A false
hit goes through the reviewed list, not through a looser rule. Not found: a quad written as hexadecimal, as one integer or in base64.

Pattern 8 does the same for IPv6: a global unicast address (first group `2000` to `3fff`, with `::` or eight groups, so times and MAC
addresses are not read as addresses; it is found after a colon, before a full stop and inside quotes or brackets) fails unless it lies in the documentation prefix `2001:db8::/32` or in `ALLOWED_PUBLIC_IPV6`.

### The personal pattern file is required

`publish/personal-patterns.local.txt` is git-ignored, so the patterns themselves never become public. The generic patterns
above cannot know your login name, home folder, domain, host names, MAC addresses or LAN range, so the scan only means
something with them. **The export and `--check` fail when the file is missing or holds no pattern**; they do not scan
without it. Copy `publish/personal-patterns.example.txt` to `publish/personal-patterns.local.txt` and replace the examples.

Format, shared by the example file, the parser (`parsePersonalPatterns` in the script) and the checks: one
case-insensitive regular expression per line; blank lines and lines starting with `#` are ignored; a line that is not a valid
regular expression is matched literally; a pattern that matches the empty string is refused. Pattern numbers count the
non-comment lines from 9 on, so a hit "pattern 12" is the 4th pattern line of your file. The test
`tests/unit-scripts/publish-export.test.ts` also runs the scan on this repository when the local file exists, so
`pnpm check` catches a personal value early; in a clone without the file that one test is skipped.

### Exceptions

There are two kinds of waiver, and no pattern outside them is waivable:

- `path`, in `publish/scan-exceptions.txt` (tracked): waives the secret-shaped findings (patterns 1, 2 and 6 and the
  secret-looking file names) for that exact path: throwaway test keys and tests that invent a key.
- `path :: text`, in `publish/scan-exceptions.local.txt` (git-ignored, next to the personal pattern file, never exported; the
  script reads both files): waives a personal-pattern hit in that file when the match lies inside `text` on its line. It is for a
  false positive in generated third-party data. It names the harmless text, never the pattern. The tracked tree holds no waiver of
  this kind, so nothing in it tells what the personal patterns contain.

Adding a line is a review decision. Prefer a neutral fixture over an exception.

## Local-only files

These are git-ignored and never exported: `.claude/`, `.codegraph/`, `CLAUDE.local.md`, `AGENTS.local.md`,
`install/dev-target/local.env`, `publish/personal-patterns.local.txt`, `publish/scan-exceptions.local.txt`, `.DS_Store`, `e2e/screenshots/out/`. Private material that
stays tracked in the private repository but is denied by the export: `docs/superpowers/`, `docs/design/`, the private docs
directory, `.vscode/`, `.superpowers/`.
