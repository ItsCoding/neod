# Stack files: snapshots of an inline stack's folder

An inline stack (compose text kept by the panel, project folder under `/srv/stacks/<name>`) has its other files
snapshotted at every deploy, so a rollback can put them back. A git stack is versioned by its own repository and an image
project is out of scope for this document; for those stacks `filesVersioned` is false and the rollback restores nothing.

## What a snapshot holds

The walk (`stacks/files-set.ts`) goes through the project folder without following any link:

- every regular file, with its executable bit (any of the three execute bits);
- not `compose.yaml` and `.env` at the top of the folder (the panel owns them, and `.env` holds secrets), and not any
  `.git` at any depth;
- not live data: a path that a service bind-mounts (a file, or a folder and everything in it). The deploy reads the
  sources from the resolved model, and each snapshot records them (below), so a restore leaves those paths alone;
- not symlinks. They are listed as `Not versioned (symlink): <path>` in the deploy log, and their targets are never read;
- not a folder on another file system, a socket, a FIFO or a device;
- names must be valid UTF-8; a name that is not makes the snapshot fail.

The files together are at most 50 MB (`STACK_FILES.SNAPSHOT_MAX_BYTES`) and at most 100 000 files. Over that, or when
something cannot be read, there is no snapshot: the deploy goes on, the revision has `filesVersioned: false` and
`filesNote` says why (for example "the files are at least 61 MB (the limit is 50 MB)"). The walk stops as soon as a cap is
passed, so the figure is a lower bound, and a huge folder (a `node_modules`) is not listed in full at every deploy or every
15 s by the Files tab. A snapshot never fails a deploy.

## Repository layout

One bare git repository per stack at `<state>/<stack id>/files.git` (`/var/lib/neo/stacks/<id>/files.git`). It is
written with plumbing only (`hash-object`, `mktree`, `commit-tree`, `update-ref`); the project folder is never a work
tree and its own `.git`, if it had one, is never read.

- Each revision is one parentless commit, kept by one ref `refs/neo/r<rev>`. The commit's tree is the snapshot.
  Parentless, so dropping a ref frees everything only that revision held.
- The commit message has one line per live-data path: `x "<path>"`. A restore and the Files tab read the exclusions from
  there, so they are those of the time the snapshot was taken.
- The change list of a revision (`A`, `M`, `D` by path, at most 500 named and the total counted) is computed against
  the previous snapshot and stored on the revision row (`stack_revision.files_changed`, with `files_commit` and
  `files_note`; migration 0044). The commit id never leaves the server.
- Before a rollback writes anything, the current folder is committed under `refs/neo/pre-rollback/<ms>`, so a rollback
  can be undone by hand. Those refs are dropped after 7 days.

## Hardening

Git runs on a folder that other writers can reach (a container with a bind mount, a share client), so every call uses:

- a fresh environment (`gitEnv()`), not the server's: no `GIT_*` from outside, an own `HOME`, no system or global
  config;
- `core.hooksPath=/dev/null` and `core.fsmonitor=false`, and `safe.directory` for the repository only;
- an own index file inside the repository, and a working directory outside the project. **Deviation from the plan** (review
  M-2): `GIT_WORK_TREE` is not set. No command used here (`read-tree`, `update-index --index-info`, `write-tree`,
  `commit-tree`, `ls-tree`, `cat-file`, `update-ref`, `for-each-ref`, `gc`) reads a work tree, so the untrusted project
  folder is not named to git at all;
- file contents hashed in Node (SHA-1 blob ids), read through folders opened one step at a time with no-follow flags,
  so a link swapped in meanwhile fails the read instead of being followed.

## Retention

At each deploy (step "Snapshot files", after "Pull images") the job drops the refs of revisions that the stack no
longer keeps (the same count and days as the revision history), drops `pre-rollback` refs older than 7 days, and runs
`git gc` at most once a day (stamp file `neo-gc-at` in the repository).

## What neod reads in a stack's folder

An app may write in its folder, and neod and Compose run with more rights than the app. So before Compose opens a file for a
deploy (and for the editor's check), neod judges it: `compose.yaml`, `.env`, every file named by `include`, `extends`, `env_file`
and `label_file`, the `.env` of an included file, a build's folder and Dockerfile, and a seccomp profile file.

A file is used only when:

- it is a plain file. A pipe or a device is refused, not waited for;
- it is not too large: a compose file, also an included or extended one, 512 kB, and 1 MB for all of a stack's together (the
  largest app template of the public stores is 149 kB); a seccomp profile 1 MB; other files 8 MB;
- a link on the way leads to a place inside the same stack folder (for a git stack: the checkout). For a stack made from a folder
  or typed in (App Store apps too), `compose.yaml`, `.env`, a build's folder and Dockerfile and a seccomp profile may also lead
  into your home folder, but not into a dot folder there. neod itself cannot look into `/home` on the server, so such a file
  still cannot be opened there. What `include`, `extends`, `env_file` and `label_file` name may not.

What the compose file names:

- `include`, `extends`, `env_file` and `label_file` stay inside the stack folder, written from the folder (`env_file` and
  `label_file` also in full), on one line. Refused: a part of the path that starts with `~`, a full path with `..` in it, and a
  line break, a tab or another control character in the path (also once a variable is filled in, and also bytes that are not
  UTF-8);
- a build's folder or Dockerfile written as a path longer than 512 characters is refused (an address to build from is no path).
  One written as a path outside the stack folder is judged with the resolved model, as a mount of it would be
  ([stack-approvals.md](stack-approvals.md));
- `include` and `extends` are taken in these forms, and in no other:
  - `include` is a list, written at the top level of the file. An item is a path, or a mapping with `path` (one or a list) and, if
    wanted, `env_file` (one or a list) and `project_directory`;
  - `extends` is the name of a service, or a mapping with `service` and, if wanted, `file`. The same goes for every key `extends`
    in the file, also in a part that a merge key brings into a service. The service has to be in the file that is named;
  - each path is below the stack's folder and relative (`common.yaml`, `./sub/compose.yaml`, `../common.yaml` from a subfolder), up
    to 512 characters: letters without accents, digits, spaces and `. _ - +`, and an `@` where a folder's or file's name begins. No
    variable, no address on the network, no folder `github.com`, no name ending in `.git`. The name of a service: letters, digits
    and `. _ -`, up to 128;
  - each path and service name is a plain word or stands in quotes, on one line, without escapes, a tag or an alias. One that could
    be a number, a date or a word like `yes` or `null` (`10`, `2024-01`) needs quotes, a path may begin with `./` instead;
- neod follows them 16 files deep, 64 files in all (a file that many services extend counts once). A file that others extend is
  one document, without `---` lines. An include inside an included file has no `env_file` and no `project_directory`;
- the compose files of a stack may name 1,000 things in all: each service, each entry of `env_file` and `label_file`, each included
  file, each YAML document, and each folder on the way to a file count (the largest app template of the public stores has 20 services). A path is at most
  512 characters long;
- an `env_file` or `label_file` path may hold a variable (`${ENV_FILE:-app.env}`). Compose fills it in first, from a file of
  neod's own that holds nothing but these texts, and the answer is judged by the same rules before Compose opens it. Not in a file
  that is included with an env file, by the entry's `env_file` or by a `.env` in its folder (also the stack's own, for an include
  from there), and not in what such a file extends or includes: Compose fills those in with other values. Write the path there;
- a file that is named and is not there is refused, unless the entry says `required: false` or only a profile starts the service.

neod reads only what it can read the way Compose does, and Compose's YAML reader is another one than neod's. It refuses a compose
file, naming the line where it can, that:

- is not valid YAML or not UTF-8, holds one of the unusual line breaks (U+0085, U+2028, U+2029), or starts with a `%YAML` or
  `%TAG` line;
- names a key twice in one mapping, or has a list, a mapping or an alias as a key, or a merge key `<<` with a tag;
- has an anchor or alias name with other characters than letters, digits, `-` and `_`;
- has a word without quotes that starts with `?` or `:` inside `{ }` or `[ ]`;
- uses YAML tags of its own. `!reset` and `!override` are accepted directly at the keys of a service that name no file (`ports`,
  `volumes`, `environment` and the like);
- repeats so much through aliases and merge keys that it stands for more than 200,000 values beyond what is written (for all
  files of a stack), or has more than 2,000 aliases in one document. Anchors shared by a hundred services are far below that.

Anything else is refused with a sentence of neod's that names what it is about and says what to do: never what a file holds,
where a link leads or what a variable stands for. It refuses the new deploy (and the editor's check, the compose tab, the list of
`.env` variables) only: what runs keeps running and can be stopped, started and removed. For a stack without a frozen model those
actions act on its containers directly, and `up` is refused.

neod judges the files as they are when the deploy starts. What changes after that is held back by the limit described in "What
Compose can open" below.

A seccomp profile file is copied into the stack's state folder (`profiles/`) as it was checked and approved, and the containers
are made from the copy, also at an `up` after a `down`. When the file in the folder changes, the next deploy asks again. A stack
deployed before this was so reads the file in the folder until its next deploy.

## What Compose can open

The check above reads the files before Compose runs. As a second protection neod starts every Compose and build command with a
limit that the Linux kernel holds it to (Landlock, set with `setpriv`). It applies to Compose, the builder and every program
they start, whatever the files say by then. Such a command can open only:

- the stack's folder, to read and write (for a git stack the whole checkout);
- the stack's state folder and the files neod calls Compose with (the checked model, neod's override, the variables), to read;
- what the `build` sections name outside the stack folder, for the `up` that may build: build folders, additional contexts,
  Dockerfiles and their ignore files, build secrets and SSH key files to read, local build cache folders to write. These are the
  places you allowed or that need no question ([stack-approvals.md](stack-approvals.md));
- a temporary folder, and neod's Docker settings (`/var/lib/neo/docker`, to read and write, with any login kept there); a pull with a
  saved login gets a folder of its own instead;
- what any program needs: `/usr`, the certificates in `/etc/ssl/certs` and `/etc/docker/certs.d`, `/etc/resolv.conf`,
  `/etc/hosts`, `/etc/nsswitch.conf`, `/etc/gai.conf`, `/etc/ld.so.cache`, `/etc/passwd`, `/etc/group`, `/etc/localtime`,
  `/dev/null`, `/dev/urandom` and `/proc/cpuinfo`.

So not neod's own data beyond what is listed here, and not your home. Another stack's folder below `/srv/stacks` is never
reached through a link; a build section that names one plainly is judged like any other place it names. The folder of a stack
made from a place elsewhere counts like any other folder. A folder that holds more than one stack's files (`/`, `/etc`,
`/srv`, `/srv/stacks`, `/mnt`, `/var/lib/neo` and the like) is never given as a whole, also not to a build that names it. A
build on the Images page can open its project folder.

**Links.** A link in the stack's folder that leads elsewhere does not work under this limit. When a command fails for that
reason, neod says which file it was: put the file itself into the stack's folder. One kind of link keeps working: what a build
reads through a link to a place below `/srv`, `/mnt` or `/media` that is not a stack's folder is followed once, at the deploy.
The deploy log says where it leads, and that place is what the stack builds from until the next deploy. (A build folder or
Dockerfile written plainly as such a link is refused by the check above already; write the place itself.) A link that leads
into neod's own folders or another stack's folder is not followed: put a file or folder of your own there.

**Before a build** neod asks about everything the build reads or writes, because the builder would send a closed folder as
empty. If one would be closed, a deploy stops before anything is built or taken down and names it; a start (`up`) builds no
missing image then and says why, and images that are there start as before.

A local build cache written as a relative path is kept in the stack's folder; neod makes the folder before the build.

A folder that does not answer (a share whose server is gone) is left out, and a deployed stack can still be stopped. neod
asks a stack's folder and what its compose file binds before it looks there, so the panel goes on answering and shows no
file text or services for that stack until they do. A deploy, build, backup or restore waits up to 30 seconds for what it needs
(a sleeping NAS wakes in that time) and does not start without it: a backup fails and says which folder, rather than take less,
and no backup setting is forgotten.

**What it does not do.**

- It limits opening files and listing folders. Whether a file exists, its size and its owner can still be seen.
- It does not limit the Docker socket. What Docker is asked to mount into a container (volumes, secret and config files) is
  opened by Docker, not by Compose, and stays under the rules for approvals.
- neod itself does not run under it, and neither do your deploy hooks: a `docker compose` call in a hook is not limited.
- A credential helper, Docker context or CLI plugin that keeps its files in neod's data folder, outside the Docker settings,
  does not work under it. The switch below is the way out.

**Checking your stacks.** `sudo neo docker wall-check` says whether this server limits Compose, and for each stack whether
something its deployed model names would be refused. It starts, stops and writes nothing of a stack. After a start neod looks by
itself and shows a note on Home for a stack that would be stopped.

**When a server cannot do it** (`setpriv` older than util-linux 2.40, a kernel without Landlock, a `neo.service` from before
this release), Compose runs as it did before. Home and the deploy log say so and why. For an old unit file, run the installer
again.

**The switch.** To turn the limit off, add `NEO_COMPOSE_WALL=off` to `/etc/neo/neo.env` and run `sudo systemctl restart neo`.
Home shows that it is off. Remove the line and restart to turn it on again.

## Rollback and restore order

`stacks.rollback` (the mutation) computes the dry run (`stacks.filesRestorePlan`) and audits `stack.rollback` with
`{"filesRestored": n}`, n being replace + create + delete (0 when the target revision is not versioned). The deploy job
then, in its first step and before it writes the compose file:

1. checks every parent folder of the paths it will touch with `lstat` (a link or a file where a folder belongs stops the
   restore for that path);
2. commits the current folder as `refs/neo/pre-rollback/<ms>`;
3. deletes the files that the target revision does not have (never live-data paths: see below);
4. removes the folders that this emptied;
5. writes the target's files: each to a temp file in its folder (`O_EXCL | O_NOFOLLOW`), then a rename over the target;
   modes are 0664, or 0775 with the executable bit, and new folders 2775 (the same as zip extraction); the process owner owns them.

The job writes `stack.rollback.files` (or `stack.rollback.files.failed`) with the numbers that were really done and no
paths. A restore that fails stops the rollback before the compose file is written; the log says which path.

**Until the old revision runs, the folder only borrows its files.** A rollback that waits for an approval, fails or is
cancelled before its containers were made puts the content of the files and of `compose.yaml` back. What was there is noted in the
stack's state folder (`rollback.json`) before the first change, with the containers the stack had. So a job that was killed or a
restart does it too: the server when the job ends or after neod has started, and the next deploy of the stack (on a second server,
only the next deploy or action there, also after a power cut). neod's start never waits for it: the server waits 15 s for Docker,
leaves the files when it does not answer, and tries again later (30 s after a stack first fails, then further apart, at most an
hour). Details:

- Docker is asked about containers only when the rollback had come to the point where they can be made (a pre-deploy hook or
  `up`). Once it has a container of the stack that was not there before, its files stay, also when the job was cut off while the
  containers were still starting. A `docker compose run` container does not count. Once Docker has said that the rollback made
  none, containers made later do not count either.
- A second rollback while the files of one could not be put back keeps what was there before the first: that is what a put-back
  brings back.
- A file that was changed after the rollback wrote it is left as it is.
- Content only: a file that is put back, like one that is restored, belongs to neod and has the modes above, whatever its owner and
  mode were before. An app that needs its own (a key file it keeps at 0600, say) has to set them again, or bind the file, which a
  rollback never touches.
- `compose.yaml` is noted only when it is a plain file. A link or a pipe in its place is replaced by the rollback and not put back;
  the job log says so. The next deploy writes the file again in any case.
- What neod saved for the put-back is kept until it is done, however old it gets. Should it be gone all the same, the entry says
  so, `compose.yaml` is put back and no more tries are made.
- When the files cannot be put back (a folder in the way, no space left), the rollback's entry under Deployments says so, and so
  does the approval that waits. neod tries again later and at the next deploy; a deploy that succeeds ends it, and its files stay.
  For a cancelled rollback on a second server only the job log says it.

**What a rollback never touches** (`stacks/files-protect.ts`, the same set for the job and for the dry run). The paths
that a container may have bind-mounted right now, whether or not a snapshot says so. It is the union of

- the live-data lines of the snapshots of the target, of the deployed revision and of every newer revision;
- the bind sources of the compose texts of those revisions and of the compose file in the folder now (read without
  Compose: short and long syntax, relative sources resolved against the compose file's folder, as Compose does (for a
  git stack with a compose file in a subfolder that is the subfolder, not the checkout root), a source with a variable
  left out);
- the bind sources of the model that runs (`frozen.json`, and `frozen.next.json` of a deploy that was cut short);
- the stack's panel mounts.

So a deployed revision whose snapshot failed, and a newer revision whose deploy failed after Start, still keep their data.
Protecting too much only leaves files alone.

**A rollback does not roll back an image built here.** A `local/<name>:latest` image has no digest: the rollback starts
the current `:latest`, not the build that ran at the target revision. The rollback dialog says so when the target's images
include a `local/` ref.

## What the Files tab enforces, and what it does not

The read-only mode of a git stack's Files tab and the read-only `compose.yaml` there are **only in the web UI** (spec 3.1).
They are not a server guarantee: the Files app can write in those folders with the same login. The Assistant's file tools
enforce both on the server (`checkWrite` in `assistant/tools/files-scope.ts`). Do not read the tab's read-only mode as a
protection.

## Names

`images`, `containers`, `volumes`, `networks` and `new` are the first path segments of the Docker section, and a stack lives
at `/docker/<name>`. They are refused for a new stack (`NewStackName`: create, the wizard and Duplicate). `StackName` itself
does not refuse them, so a stack that already has such a name still loads and works; its page shows a warning, and its
overview address opens the section's list instead (its tabs, such as `/docker/images/compose`, still reach it).

## Image project folders

`<stacks folder>/.images` and each project's folder are checked with `lstat` when a project is created, changed, built (when
queued and again in the job) and deleted: a link in either place is refused, so a link planted by a container with the
stacks folder mounted cannot send a create, a build context or a delete elsewhere. A delete does remove a link that stands in
for the project's own folder (`rm` never follows it).

**No host network, no insecure sandbox in a build** (final review M-3). `docker build` runs without `--network`, `--allow`
and every other entitlement flag (`packages/host/src/real/docker.ts`), so BuildKit refuses a `RUN --network=host` step with
"network.host is not allowed" even where the daemon would grant the entitlement (checked on Docker 29.9 with the `docker`
driver: the client has to ask for it). The build job also reads the Dockerfile right before the build and fails it when a
`RUN` or `ONBUILD RUN` sets `--network` to anything but `default` or `none` (a variable included) or `--security` to anything
but `sandbox` (`assertBuildFlags` in `docker/image-projects/dockerfile.ts`), so the build never reaches Docker. A base image's
own `ONBUILD` triggers are not in the file; the missing entitlement still refuses them.

## Procedures

All use `authedProcedure`, except `filesDiff` (below).

- `stacks.filesStatus { name }`: the folder against the deployed revision's snapshot: `state` (`none`, `clean`, `unavailable`,
  `changed`), `changed` count, up to 50 `paths`, and `note`. `none` for a stack that is not inline, not deployed, or
  not versioned.
- `stacks.filesDiff { name, rev, path }`: one file of a revision against the revision before it; text up to the
  editor's size limit, otherwise `binary` or no text. NOT_FOUND when the path is not in the revision's change list.
  `path` is a relative, normalised path (no `..`, no leading `/`). **Deviation from the spec** (review M-4): it returns file
  content (`config/*.env` in subfolders included), which the Files app gives only through its gate, so it uses
  `terminalShellProcedure`: a login of the last 12 h and the transport rule. The diff dialog asks for the sign-in again
  when that fails. Status and the restore plan return paths only and keep `authedProcedure`.
- `stacks.filesRestorePlan { name, rev }`: `replace`, `create`, `delete` lists and a `total`, for the rollback dialog, the
  Assistant's `stack_rollback` (a plan that touches files needs `restoreFiles: true`, which always asks) and its approval card.
- `stacks.directoryFolder { name }`: `{ path }`, the real path of a directory stack's folder, checked again by the rule of its
  creation (`checkDirectoryReal`); INVALID when the folder was moved or replaced by a link that leads out of the roots. The
  Assistant's file tools confine every call to it (final review I-1).
- `stacks.revisions` carries `filesVersioned`, `filesChanged` and `filesNote`.
