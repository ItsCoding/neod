# File browser next to the terminal

A file tree beside the terminal sessions: browse the host, upload, download, create, rename, delete and edit text files. It is file access on the host behind the panel login, so it follows the rules of the terminal.

## Wave 2 additions

Several items can be ticked (checkbox column, shift and
ctrl click, select all; a select mode, where a tap ticks) and acted on together: download as one streamed zip (store only; links are
never followed; entries outside the root are refused; bounded in entries and bytes; it takes one of the 4 transfer slots), delete
with one confirmation that counts them, copy or move to a folder picked in a dialog. A whole folder uploads (folder picker or
dropping folders): each entry name is checked (no `..`, no absolute or hostile names), the per-transfer limits for count, bytes,
depth and name length hold, existing names ask replace or skip once for the batch, and a cut-off removes what it created.
Dragging rows onto a folder or a breadcrumb moves them; a move between the host side and a share is still refused (two accounts).
The files of a Docker volume can be browsed and downloaded read only (stack Storage tab and Volumes).

## As built

### Who the files belong to (hybrid identity, no ssh)

Uploads and downloads are direct streams between the browser's HTTP request and a local unix socket: no ssh, no SFTP, no extra hop that caps the speed. Two socket-activated file services (install stage 73) do the work, one helper process per connection (`Accept=yes`, the connection is the helper's stdin and stdout):

| Service | Socket | Runs as | Serves |
|---|---|---|---|
| `neo-files-host` | `/run/neo-files/host.sock` | the login user (`NEO_LOGIN_USER`, the account the terminal runs as; set by a drop-in `neo-files-host@.service.d/10-login-user.conf`) | everything else: home, `/etc`, `/var/log`, `/` ... |
| `neo-files-roots` | `/run/neo-files/roots.sock` | the neo service user, in a sandbox | `/mnt/neo` (every NAS share), `/srv/stacks`, `/var/lib/libvirt/images` |

The server picks the service by path (`createRoutingExecutor` in `executor.ts`): the three folders above go to the roots service, every other path to the host service. There is one path space, one policy layer (`service.ts`, the zod schemas, the audit) and one API. A rename between the two sides is refused ("download it and upload it again"), because it would have to copy between two accounts.

- **Host files** are accessed as the login user, with that user's normal Unix permissions, on the whole file system, no allowlist, **no root mode**. The kernel's permission check is the boundary. The unit is `User=<login user>` with a light sandbox that only takes away what a file service never needs (no network, no new privileges, no setuid files, no kernel tunables). It is not the neo user and not root.
- **Shares, stacks and images** are accessed as the neo user, because that is the account that mounts, backs up and deploys there. The roots helper is confined three times: (1) it refuses any path outside its three folders (`--allow=` in the unit, compared as strings after the path rules); (2) it resolves the links of every path a request names (the deepest existing ancestor, and the file itself where the operation looks through links: read, download, list, write, the folder and the name of an upload) and refuses, with "That link leads outside the served folders", a path that resolves outside the **share or stack it was named under** (`/mnt/neo/<share>`, `/srv/stacks/<stack>`; the images folder is one unit; `--split=` in the unit names the two folders whose children are separate, and the image projects below `/srv/stacks/.images` are separate again, see "Listing and searching"), so a link in a share cannot reach `/etc`, neod's state, a stack, another share, and a link in a stack cannot reach another stack, for any operation; links that stay inside their share or stack keep working, and a share or stack folder that is itself a link is refused. A read and every temporary or in-place write are also checked after the open (`/proc/self/fd`), against a link swapped in between; (3) the unit is an allow-list: `/var` and `/run` are empty in it (`TemporaryFileSystem`), only the image folder is bound back, `ProtectHome`, `ProtectSystem=strict` with write access to the three folders only, `PrivateTmp`, `PrivateDevices`, `PrivateNetwork`, no capabilities, `/etc/neo` closed. A listing shows a link that leads out of its share or stack as "other" and does not describe its target. A served folder itself (`/mnt/neo`, `/srv/stacks`, the image folder) and a mount point (a share) cannot be deleted from the browser. **Permissions of new files:** the default umask stands (0644 files, 0755 folders), so nobody who shares the neo group number on an NFS v3 server gains write access to what the browser creates in a share or in the images folder; only under `/srv/stacks`, which is 2775 for the `neo-stacks` group with files 0664, the helper makes what it creates group-writable (`--group-write=`).
- **The root helper (neo-helper) is not widened and not used.** Nothing runs as root except systemd starting the units.
- **Socket access control**: both sockets are `root:neo` mode 0660 in a `root:neo` 0750 directory, the same way as `neo-helper.sock` (Node has no `SO_PEERCRED`). Only root and the neo user can connect. What the neo user may then do with the host service is what the login user may do; the panel's gate decides who gets that (next section).

#### Why the roots service is a service of its own (the stale mount namespace)

`neo.service` has `ProtectSystem=strict` and a mount namespace that is a copy made when it started: a NAS share that was already mounted then is read-only in it (and `/mnt/neo` is not in its `ReadWritePaths` anyway), so a write from the server process fails with EROFS. The jobs (`vm.backup.folder`, stack deploy, Docker backup repo init) solve this with a transient unit per job, which starts from the host's namespace and sees every share as it is. A socket-activated instance per connection is the same idea for one file call: every call starts in the host's namespace at that moment, so a share mounted before or after `neo.service` started (or remounted by systemd) is writable at once, with no per-share configuration. `ReadWritePaths=-/mnt/neo -/srv/stacks -/var/lib/libvirt/images` makes the three folders writable in the instance. `tests/integration-real/files.test.ts` tests this on the dev target: the neo.service namespace (entered with `nsenter`) gets "Read-only file system" for a write into a share, while the file service writes to a share mounted after it was in use, and again after `neo.service` is restarted.

Deviation from the first brief of this change: the direct roots are not read and written by plain calls inside neo-server, but by the roots service over the unix socket, because of exactly that namespace; the byte streams are still direct (browser request to socket and back, with backpressure), only through the helper's code (atomic save, temp-file upload, conflict checks) and not through `fs` in the server.

#### The protocol

The helper (`apps/server/src/files/helper-main.ts`) reads one request line (JSON), then the request body (a file being saved or uploaded), and answers with one header line `NEOFILES1 <json>`, then the answer's body (a file being read or downloaded). Lines before the header are ignored. It uses `node:` modules only, so it starts fast and loads nothing from the app. When the connection drops it removes its temporary files and exits; the server end uses `allowHalfOpen` so it can finish writing the request and still read the answer.

Two read ops serve the Info dialog (`files.info`, `files.count`; both have the gate of `files.list` and write no audit row). `info` is `stat` plus the owner and group of the entry itself, as ids and, where `/etc/passwd` and `/etc/group` have them, names; other account sources (LDAP and the like) are not asked, so those stay numbers. `count` walks a folder as the user that lists it, breadth first: the bytes, files and folders below it and how many entries could not be read. A link is counted and never followed, and another file system mounted inside is counted as a folder and not entered. It stops at 200 000 entries, after 10 s, or where a folder holds more names than a listing does or lies more than 64 levels deep, and then answers `complete: false` ("at least …"). There is no cancel; the limits bound it.

Two ops serve neod's own use of the home folder (`apps/server/src/storage/home-targets.ts`, never a route of its own). `statfs` answers the free and total bytes of the file system a path is on (a link is followed) and its device id (`st_dev` as a decimal string); like every quick call it ends at the quick-call time limit when the path does not answer (a stale NFS mount), it never hangs the caller. `home` also says the `uid` and `gid` the helper runs as, and `create` of a folder takes an optional `mode` (`0o700` for the private folders below `~/.neo`; the umask still applies). `HomeTargets` is the only code that makes folders below the login user's home for neod: through the host helper (so they belong to the login user, and `neo.service` keeps its `ProtectHome=yes`), one level at a time, never the home folder itself, never a dot folder except `~/.neo`, at most 8 levels, and a link at any level is refused.

Files: `ops.ts` (the operations), `helper.ts` (the loop), `executor.ts` (socket, routing and in-process executors), `service.ts` (limits, locks, time-outs, error mapping, the list of places), `routes.ts` (upload and download), `gate.ts`, `routers/files.ts`. Wire types and limits are in `packages/shared/src/files.ts`. Units: `install/units/neo-files-{host,roots}.socket` and `neo-files-{host,roots}@.service`, stage `install/stages/73-files.sh`; `uninstall.sh` removes them (and the drop-in), `verify.sh` checks the sockets (state, mode, owner), that the neo user gets an answer from each, and that the host service has `User=` the login user.

### Places

`files.home` returns the places the browser offers: **Home** (the login user's home), **Host** (`/`), **Shares** (`/mnt/neo`), **Stacks** (`/srv/stacks`), **Images** (`/var/lib/libvirt/images`), each with `available` (it exists) and `as` (`login` or `neo`). The UI has a place selector in the toolbar; the tree and the breadcrumbs work on the one path space. Without NAS support or Docker the corresponding place is greyed out. The roots are fixed in `main.ts` (the stacks one follows `NEO_STACKS_ROOT`; the unit's `--allow` list has `/srv/stacks`, so a different stacks folder needs a drop-in).

### The gate

The same as creating a terminal session:

- tRPC `files.*` use `terminalShellProcedure`: a signed-in session, the transport rule (refused unless HTTPS, Tailscale or a local connection, with the terminal's message, audited as `terminal.refused transport`), a password login from the last 12 h (the client opens the re-auth dialog and retries), and for a mutation the CSRF token. Origin and Host are checked by the app-wide hooks.
- `PUT /api/files/upload` and `GET /api/files/download` run `gate.ts` with the same rules: session cookie (401), transport rule on the TCP peer, 12 h login, and the CSRF token for the upload (the Origin hook has already checked every non-GET). A download needs an allowed `Origin` or, for a plain link, `Referer`, and is refused when `Sec-Fetch-Site: cross-site`.
- There is no separate feature flag: the browser is on with the `terminal` feature and a `FilesService` in `AppDeps`. A terminal session that runs in a machine (VM target) shows that machine's files, as its terminal login user, with `terminal.vms` on and through the machine's terminal access: see "Files in a machine" below.

### Files in a machine

The Files app, opened from the Terminal's Files button on a session that runs in a VM (the remote view), browses that VM's file system as the session's login user (the VM user of its terminal access). One banner above it names the machine, `<user>@<address> · machine` and, where this device only watches, "View only: take the session over to change files"; its buttons are "Open this folder in the terminal" and "Back to your files". The VM's files have one path space: Home and the machine's `/`; shares, stacks and images are the host's and are not offered for it. In a window with a sidebar the host's own places stay in the sidebar, with the machine as a row marked under them, and opening one of them leaves the machine's files. Both ways out wait for a running upload and ask before unsaved text is dropped. Everything else (list, read, edit and save with the conflict check, create, rename, delete with trees, upload, download, the size and type limits, the permission messages) is the host's code: the helper (`ops.ts`, `helper.ts`, `protocol.ts`) is sent to `node` in the machine at every call.

- **Which machine** is never sent by the browser: the calls carry `session` (the terminal session id) and, for changes, `device` (the browser's device id). The server finds the machine from its session registry (`files/machines.ts`). Without `session` a call is about the host, as before. A session that is unknown is 404, one that has ended 409, a machine without `terminal.vms` 501. **Changes** (save, create, rename, delete, upload) need the session's controller device (403 otherwise, like pasting a file); reading and downloading are open to a device that only watches (the Files app says "View only: take the session over to change files").
- **Gate**: the same `terminalShellProcedure` and `gate.ts` as the host's files (login, transport rule, 12 h login, CSRF, Origin).
- **Audit**: the same actions as for the host, with the machine in front of the path (`files.write` target `vm-web:/home/dev/a.txt`).
- **Button**: on when the machine is a usable terminal target (running, with an address, enrolled); off with the reason in its tooltip otherwise ("vm-web is not running", "vm-web is not reachable", "Terminal access is not set up for vm-web", "Checking whether vm-web is reachable"). What the machine itself lacks shows inside the Files app: "Node.js is not installed in vm-web ... install it in the machine (for example `sudo apt install nodejs`)" with a Try again button.
- **Limits**: 4 small calls and 2 transfers at once per machine (each is an ssh connection), 30 s per small call and for the first answer of a download, the upload and editor limits of the host. `ServerAliveInterval` makes a dead connection end within about a minute.

### Audit

`files.write`, `files.write.conflict`, `files.create`, `files.mkdir`, `files.rename` (target `from -> to`), `files.delete`, `files.delete.recursive`, `files.upload`, `files.download`, `files.preview`, and `<action>.failed` for a failed attempt, with actor, address and path. Never file contents. Listings and reads in the editor are not audited. A preview writes one `files.preview` row per opened file: for the request that starts at byte 0 and asks for more than 2 bytes (Safari probes with `bytes=0-1`); seeking adds none.

### Paths

Absolute and normalised: no `..`, `.`, `//`, trailing `/`, NUL or control characters (Cc, Zl, Zp), at most 4096 characters. They are refused by the zod schemas before anything runs and again by the helper. File names are one segment of at most 255 bytes. A file whose name has a control character is listed but cannot be addressed by path.

Errors read like: "Permission denied", "Not found", "Already exists", "The folder is not empty", "That is not a folder", "There is no space left on the device".

### Symlinks and races (decisions)

- Symlinks are shown (`-> target`, or broken) and followed as the user would; listing and `stat` describe the link itself.
- **Saving through a link** writes the link's target (the resolved file and its folder), the link stays a link. A dangling link is "Not found". Deleting a link deletes only the link. A recursive delete never follows links.
- **TOCTOU.** The racing party differs by place. On the host side the helper runs as the user whose files it touches, so a racing change of a path (a swapped symlink) is made by that user or by something running as them (or by another local user in a shared folder): the helper's reach is the user's own reach. In shares, stacks and images the racer can be a NAS client or a container that writes its bind mount (often as root), and the helper is the neo user, so the consistency measures below matter for more than consistency, and the confinement above is the boundary. What is protected:
  - A save writes a temporary file next to the target (`O_EXCL|O_NOFOLLOW`), `chmod`/`chown` to the old mode and owner (best effort), fsync, a last look at the target (inode, mtime, size), then `rename`; the folder is synced. A file that has another owner, or several hard links, or whose folder is not writable is written in place instead (the answer says `atomic: false`, the UI says so).
  - The conflict token is mtime in nanoseconds and the size, taken from `fstat` of the open file, so reading and the token cannot disagree. A changed or deleted file is a conflict; the UI offers Overwrite (`force`) or Reload.
  - Saves, renames and deletes of one path run one after the other in the server, so two saves from one read cannot both pass the check. What is left is the time between the helper's last look and the `rename` (microseconds) against a program outside neod writing at that instant.
  - Rename and upload never replace silently: regular files are moved with `link()` + `unlink()` (fails at once if the name is taken); where hard links are not possible, and for folders and links, it is a check followed by `rename`, which has that small window.
  - Opening for read or download uses `O_NONBLOCK` and `fstat`: only regular files are read (a FIFO cannot hang the helper, a device is refused).
  - A recursive delete first walks the folders and refuses, before deleting anything, when it meets a mount point (another `st_dev`): a mounted NAS share is not emptied by accident. `/`, a served folder and a share's mount point are refused. The deletion itself is `rm -r --one-file-system` (GNU coreutils, run without a shell): it walks with `openat`, so a folder that is swapped for a symlink while the tree is walked cannot redirect it into another stack or share, which a walk by path would allow. The folder the target is in is checked again right after the pre-scan (which can take long on a big tree), and `rm` gets the resolved path of that folder, so what is left is the time between that check and `rm` opening the path. On Linux there is no fallback to a walk by path: if `rm` cannot run, the delete fails with a message. (On a developer's Mac, with BSD `rm`, the helper walks by path; the real hosts are Debian.)
- Residual window of the confinement: the check of the resolved path is made just before the operation, and for reads, temporary files and in-place writes again after the open; a racer with write access in a share or stack who swaps an intermediate folder for a link in the microseconds between the check and a `rename`, `link` or `mkdir` by path can still make that one operation land elsewhere, but only where the unit lets neod write (the three folders), because the rest of the file system is read-only or absent in the service. Node has no `openat2(RESOLVE_BENEATH)`; a native helper would close it. Listing a folder (`opendir` by path) has no post-open check: in that window the names of a folder outside the unit's share can be read, nothing else.
- On the mock host the browser works on a folder (`NEO_MOCK_FILES_DIR`, a seeded temp folder by default, with `mnt/neo/nas`, `srv/stacks` and `var/lib/libvirt/images` in it) as its root `/`, with the same routing and the same `--allow` confinement for the three folders; an absolute symlink inside it that points out of it is followed by the kernel. The mock is for development only.

### Limits

| What | Limit |
|---|---|
| Editor | 2 MiB, UTF-8 only; a NUL in the first 8 KiB means binary (no editor, download offered) |
| Upload | `NEO_FILES_MAX_UPLOAD_BYTES`, default 4 GiB; `Content-Length` required; refused before a byte is sent; the helper counts the bytes |
| Listing | 20 000 entries or 3 MiB of JSON (long names), then "truncated" (the browser says "Only the first N entries are shown") |
| Calls | 8 small calls at once, 4 transfers at once (the excess is refused, not queued), 30 s per small call; each service accepts 32 connections |
| Download | one file, streamed, no ranges; folders and several items as one zip |
| Folder size (Info) | 200 000 entries, 10 s, 64 levels, then "at least" |
| Preview | one file, single byte ranges; 8 streams per session and 12 in all, apart from the transfers (one more ends the oldest); ended after 5 minutes without a byte sent |
| Line endings | CRLF is kept when at least half the line breaks are CRLF, otherwise the file is saved with LF |

A file of more than 3000 lines is edited without the highlighted copy and the line gutter (the compose editor's "lite" mode); the editor is the compose editor component with `language="plain"` (so it also loads `docker.css`).

### Uploads and downloads

Upload: `PUT /api/files/upload?dir=&name=&overwrite=0|1`, the file as the raw body, streamed to `.neo-upload-<random>.part` in the target folder, fsynced, then moved into place (`link()` without overwrite, `rename()` with it). If the connection breaks, the helper sees the end of input before the announced size (or the socket goes away) and removes the part file. The browser checks the name first (`files.stat`) and asks Replace or Skip; a 409 from a race asks the same.

Download: the UI first calls `files.stat` through the gate (so a re-login or a refusal is a message, not a failed download), then the browser fetches the link, which streams as `attachment`. `Content-Disposition` has an ASCII `filename` (anything but printable ASCII, quotes, backslash, `%`, `;`, `/` replaced) and the real name percent-encoded in `filename*` (RFC 5987); `nosniff`, `no-store`. A file that shrinks while it is sent ends in an error and a closed connection, never a short file that looks whole.

Preview: `GET /api/files/preview?path=` (with `session` for a machine's file; a device that only watches may use it) shows a file inline. It has the gate of the download, so the network access policy applies, and in addition refuses a `Sec-Fetch-Site` that is present and not `same-origin`. The content type comes from the table `FILE_PREVIEW_TYPES` (`packages/shared/src/files.ts`) by the extension of the name that was asked for, never from the file; anything outside the table (HTML, XML, JavaScript, text, Markdown) is 415. SVG is in the table and only shown as an image. A `Sec-Fetch-Dest` that is present has to fit the type (`image`, `video`, `audio`; a PDF: `document` or `empty`). Headers: `nosniff`, `Content-Disposition: inline`, `Cross-Origin-Resource-Policy: same-origin`, `no-store`, `Accept-Ranges: bytes` (not for a PDF, so that a browser's viewer keeps the first, full answer; there is no `HEAD`) and a CSP of its own, `default-src 'none'; sandbox` (a PDF: `default-src 'none'; frame-ancestors 'none'`, because a browser's PDF viewer does not work in a sandbox). One byte range (`bytes=a-b`, `a-`, `-n`) is answered with 206, one that is not in the file with 416; any other `Range` header is ignored. The helper's `download` op takes the range and works it out from the size of the file it opened.

Previews do not take transfer slots. They have a pool of their own, 8 streams per session; one more ends that session's oldest stream. Every stream holds a helper, and a helper socket takes 32 connections, so all sessions together have at most 12 (`PreviewSlots`): one more ends the oldest of any session. A stream whose helper has not answered yet counts and cannot be ended; when only such are in the way the request is refused with 503, and a start that is not answered within the time of a small call is given up. A stream that has sent nothing for 60 s (a paused player) is ended by closing its connection; the player asks again with a `Range` when it goes on, and the web app makes a player that leaves the page let go of its stream. On a machine every range is a new ssh connection, so seeking there is slow.

#### Large uploads and the Cloudflare tunnel

Cloudflare caps request bodies at about 100 MB (the free and Pro plans), so a very large upload only works over the LAN or a Tailscale name. The browser cannot know for sure that it is behind a tunnel, so the upload tray adds a hint to a failed upload when the file is larger than about 95 MB and either the server answered 413, or the connection broke off and the page was opened by a public https name (not an address, not `localhost`, `*.ts.net`, `*.local`, `*.lan`, `*.internal`, `*.home.arpa`): "A Cloudflare tunnel accepts about 100 MB per request: open neod by its LAN or Tailscale address to upload larger files." (`apps/web/src/features/files/upload.ts`). Nothing is blocked up front: the limit is the tunnel's, not neod's (`NEO_FILES_MAX_UPLOAD_BYTES`, default 4 GiB). Downloads have no such cap.

### Zip extraction

`files.extract` (`{ path, target: "folder" | "here", onConflict: "ask" | "replace" | "skip", removeZip }`, plus the usual `session` and `device` keys) unpacks a `.zip` file. It has the gate of `files.create` (session, transport rule, login from the last 12 h, CSRF) and runs in the helper that owns the path (the roots helper for shares, stacks and images; the login user's helper elsewhere; a machine's helper for a terminal session on a machine). Nothing new is privileged: it is one more op of the sandboxed helpers, written on Node modules only (`files/unzip.ts` reads the archive with `node:zlib`; it is one of the modules shipped to machines).

The archive is read and checked before the first byte is written; any of these refuses the whole extract (`INVALID` or `TOO_LARGE`):

- a damaged structure: no end record, a central directory outside the file, a local header whose name, method or (without a data descriptor) size or CRC differs from the central record, an entry's data reaching into the directory. ZIP64 is honoured.
- a method other than store and deflate, or an encrypted entry.
- a name that is absolute (`/x`, `C:x`, `//host`), has a `..` segment, a NUL or control character, a part over 255 bytes, a path over 4096 bytes, or more than 32 levels. `\` counts as `/`; a leading `./`, `.` parts and repeated `/` are dropped.
- two entries of one name after that, or a file, link or device that is also the folder of another entry.
- more than 20 000 entries, or more declared bytes than a folder upload may hold (64 GiB), or a bomb: an entry above 1 MiB whose size is more than 100 times its packed size.

Entries that are skipped and listed in the answer (`skipped`, at most 500 names, then `skippedTotal`): symbolic links (`link`), devices, pipes and sockets (`special`), everything under `__MACOSX/` (`macos-metadata`), and names that are not plain ASCII and carry no UTF-8 flag, or are flagged UTF-8 but do not decode (`name`).

`target: "folder"` extracts into `<folder of the zip>/<zip name without .zip>/`. When that folder does not exist, the entries are written to a hidden `.<name>.extract-<random>` folder next to it, which is renamed into place at the end; a failure, a refusal or a hang-up removes it. When the folder exists, the extract behaves like `here` inside it. `target: "here"` extracts into the folder that holds the zip.

Conflicts. Before any write a dry run looks at every place an entry would go, with no link followed: a link or a plain file where a folder is needed, and a folder where a file should go, refuse the whole extract. A name that exists where a file should go is a conflict. With `ask` the answer is `{ status: "conflicts", conflicts, total }` (at most 500 names) and nothing is written; the browser shows the list and asks again with `replace` (a file replaces a file: written to a temporary file in the same folder, then renamed over the name, so a link there is replaced and not followed) or `skip` (the existing name is kept and counted in `kept`).

Modes. In the stacks folder (group-writable, umask 002) a file is 0664 and a file whose archive mode has any execute bit is 0775, folders are 2775. Elsewhere files are created 0666 and executable ones 0777, folders 0777, each less the process umask. The setuid, setgid and sticky bits of an entry are never read, so they are never applied. Files are opened with `O_CREAT | O_EXCL | O_NOFOLLOW` in a folder reached step by step without following links.

A failure after some files were written in `here` mode (or in an existing folder) ends with `INCOMPLETE` and a message with the count and up to 20 written paths. A write that fails before any file is complete takes away the folders it made. `removeZip` deletes the zip only after a `done` answer. Like `copy`, the call keeps the helper's input open: the end of it is a hang-up, which stops the work, and the call has the longest-copy time limit (30 minutes) and takes one of the 4 transfer slots.

Audit: `files.extract` with `<path> (<n> files, <n> folders, <n> skipped, <n> replaced)`, `files.extract.conflicts` with `<path> (<n> conflicts)`, `files.extract.failed` with the path. Entry names and contents are never audited or logged.

### Listing and searching (the Assistant's file tools)

Two more read ops of the sandboxed helpers, on Node modules only (`files/search.ts`, the glob matcher, is shipped to machines with the rest). `files.tree` (`{ path, maxDepth: 1..4 = 2, maxEntries: 1..500 }`) lists the entries below a folder breadth first, as paths relative to it, so a cut keeps the upper levels; a link is listed as `symlink` and never entered, and a mount point is listed and not entered. `files.grep` (`{ path, pattern, literal, glob, skip, maxMatches: 1..200 }`) searches the text files below a folder: a regular expression (JavaScript, unicode mode, at most 200 characters) or, with `literal`, a plain text; every hit carries the line before and after, lines are cut at 1000 characters, a file over 2 MiB and a file with a NUL in its first 8 KiB are not read but counted (`skippedLarge`, `skippedBinary`), links are not followed, and `skip` leaves out relative paths and whole subtrees. A `glob` knows `*`, `**`, `?` and `{a,b}`; it is matched against the path below the folder, or against the file name at any depth when it has no `/`. The helper stops after 10 s and answers with `truncated: true`; the regular expression runs in a `node:vm` context with that time limit, so a pattern that backtracks without end costs at most the budget. Both have the gate of `files.list`, write no audit row, and the helper checks the folder like a `list`.

The image projects (`/srv/stacks/.images/<name>`) are units of their own, like the stacks: the roots helper adds `<--group-write folder>/.images` to its split folders itself (`withImageProjects` in `files/ops.ts`), so a link in one project cannot reach another project, a stack, or anything else outside its own folder. `unitOf` takes the longest split folder that holds the path.

### Interface

`apps/web/src/features/files/` is router-free: `FilesBrowser` takes `initialPath`, `onOpenInTerminal?`, `onPathChange?`, `onDirtyChange?`, `onUploadingChange?`, `placeSwitch?`, `onOwnPlace?` and `className` among others (`FilesBrowserProps` lists them all). `placeSwitch={false}` is for a host that offers no switch between the places (a panel that follows its terminal): no Place select and no places in More. `onOwnPlace` is for a machine's files in a window with a sidebar: the column then lists the host's places with the machine marked, and calls it when one is opened. The browser fills the box it is in and adapts to that box's own width: below 560 px (`NARROW_BELOW` in `layout.ts`) the toolbar is the narrow one, the tree is no longer beside the list and the Modified and Mode columns go; at 380 px and below the size column goes too. It needs the app's providers (QueryClient, Toast, Reauth) but no router.

**Narrow toolbar.** Below that width, or in a narrow app window and on the phone, the toolbar is two rows: Parent folder, Refresh and the path; then Split (in the Files window), New, Upload and More. More holds Select items, Show hidden files, Folder tree (a sheet; not offered where the tree is in a sidebar), Type a path, Upload folder, "Open this folder in the terminal" (where the wide bar has it) and, where the wide bar has the Place select, the places. While select mode is on, the More button looks pressed and is called "More actions, selecting items".

Files is an app of its own (`features/files/FilesPage.tsx`, one window; on the phone its own app with a places list, a folder and a file as screens: `/files?path=&file=`). The Terminal's "Files" button (desktop toolbar and phone header, `features/terminal/Workspace.tsx`) opens it at the session's folder (home when that is gone): `/files?path=<cwd>&session=<id>` for a session on the host, and the remote view `/files?target=<machine>&path=<cwd>&session=<id>` for a session on a machine (see "Files in a machine"). "Open in terminal" (types `cd '<path>'` into the session and brings the Terminal forward) is offered only while this device controls the session: the Terminal registers it (`features/files/terminal-bridge.ts`). Unsaved text in the editor and running uploads are guarded by the Files window itself (closing the window, Quit, and leaving a machine's files). The panel beside the terminal (`FilesPanel`, `neo.terminal.files`) is gone.

Opening a file goes by its extension (`previewKindOf`): an image, video, audio or Markdown file opens in a preview dialog (`FilePreview.tsx`) with Previous and Next through the previewable files of the folder, Download, and Edit for Markdown and SVG, except where the file is read-only (Markdown is read with `files.read`, rendered by the App Store's Markdown renderer, without raw HTML and images). A PDF opens in a new tab through a link with `rel="noopener"` (not `noreferrer`: the gate needs the referrer); on iOS it is downloaded. Everything else opens in the editor. **Info** in the row menu (also in a read-only browser) shows name, path, type, size, modified, permissions, owner, group and a link's target; a folder's size is counted then (`InfoDialog.tsx`).

### How the desktop view can embed it

Render `<FilesBrowser initialPath=... onOpenInTerminal=... />` in a window's content box (it fills its parent and is a size container). The window owns size, position and persistence. Wire `onDirtyChange` to the window's close guard. `useFilesApi`, `useUploads` and `useDownload` are the hooks of the same folder for a window that wants its own chrome. Dev: the Vite dev server proxies `/api` as well as `/trpc`.

### Tests

Server: `files/service.test.ts` (real temp folders: traversal, symlinks, permissions, limits, atomic save, conflict, concurrent saves, upload cleanup), `files/routes.test.ts` (gate, upload, download, header injection, audit), `files/executor.test.ts` (a real unix socket per test: round trip with 3 MiB, banner noise, a missing socket, hang-ups, the time limit, a cut-off upload, the roots confinement, the routing by path and the places), `routers/files.test.ts`. Machines: `files/vm-executor.test.ts` (the same steps through the in-process helper and through the real bootstrap over a fake ssh, hostile names, bad paths, loops, aborts, ssh and Node failures), `files/vm-helper.test.ts`, `files/machines.test.ts` (routing by session, controller rule, the HTTP routes), `routers/files.machine.test.ts`, `packages/host/src/real/terminal.test.ts` (`spawnRemote`), `tests/fakes/fake-vm-ssh.ts`. Web: `FilesBrowser.test.tsx`, `FilesBrowser.machine.test.tsx`, `paths.test.ts`, `terminal/files-access.test.ts`, the files cases of `Workspace.test.tsx`. e2e: `e2e/tests/files.spec.ts`. Real host: `tests/integration-real/files.test.ts` (the installed release's `FilesService` with the two socket services on the dev target: owners and modes of the sockets, the host service as `user`, the roots service as `neo` on tmpfs "shares" mounted before and after `neo.service`, four parallel transfers of 100 MiB with a hash check, cut-off uploads, the confinement, the secret paths).

### Notes

- **Compose files.** The browser can edit `/srv/stacks/<stack>/compose.yaml` directly, outside the stack editor's risk review (the acknowledged-risk and recent-login rule of the Docker feature). The terminal can do the same and the file gate is the terminal's gate, so no new capability, but a change made here is not reviewed by the stack editor; redeploy through the stack page.
- **Open in terminal** types Ctrl-U and `cd '<path>'` into the session's foreground program. Ctrl-U clears a half-typed shell line first; a program that is not a shell prompt (sudo asking for a password, vim, a REPL) receives the text as input.

### Deferred review findings

From the opus review of this branch (all Important findings and the cheap minors are fixed):

- m-2 (second half): an upload with "replace" over a file owned by someone else uses temp file and rename, so the owner becomes the neo user (`write()` keeps such files in place). Changing it would make the upload non-atomic.
- m-4 (first half): no idle timeout on a transfer in the server, a browser that stops reading a download holds one of the 4 transfer slots until the connection closes. The units have `RuntimeMaxSec=6h`.
- m-7: `--allow=/srv/stacks` is fixed in the roots unit while the server follows `NEO_STACKS_ROOT`; stage 73 could write the list into a drop-in from the environment. `/run/neo-files` stays until reboot after an uninstall.
- m-9: names with Unicode format characters (a right-to-left override) are shown as they are.
- m-D (second round): `list` has no check after `opendir`, see the residual window above.
- m-G (second round): the images folder and the stacks folder under the new sandbox are written in the real-host test (`files.test.ts`, "images and stacks folders"), on a normal folder. A host where `/var/lib/libvirt/images` is itself a link to another disk is not tried.

### Known gaps

- Multi-select, folder upload and download (zip), copy, drag to move and the read-only Docker volume browser are built; their limits are listed above.
- Download has no ranges (only the preview has), so an interrupted download starts over.
- A save that has to be written in place (folder not writable, other owner, hard links) is not atomic.
- A machine's files need Node.js 18.19, 20.6 or newer in the machine, on the PATH of ssh commands or in the login user's own nvm, fnm, volta, asdf, mise or n folder (see "Files in a machine"); there is no fallback for a machine without it, only the message saying what to install. One ssh connection per call: a folder with many entries or a long chain of small edits is slower than on the host.
- ACLs and extended attributes of a replaced file are not kept by an atomic save.
- One helper process per call (a Node start of about 50 ms), by design: no state between calls.
- The roots list is fixed: a stacks folder other than `/srv/stacks` needs a drop-in for `neo-files-roots@.service` (`--allow=`).
- A rename between the host side and a share is refused (two accounts); download and upload instead.
