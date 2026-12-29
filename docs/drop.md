# neod Drop

Drop is a place to hand files, folders, text and pictures between your own devices, and to share them with other people through links
and rooms.

Drop is one page: the place to put things in, and one list of what you sent and shared. Its settings are behind the gear.

## Who is it for

Drop files or a folder on the page, paste, or add a text, and neod asks who it is for. The upload starts at once and you can
answer while it runs. Choose nothing and it stays in your list, for your own devices. **Share** on a row asks the same.

The card names what it holds. What you add while your choice has not been carried out goes the same way; once it is being
carried out, something new gets its own card. What you paste while a card is open goes to your list, never onto the card. A
card you leave without answering is gone when you come back: the files are in your list.

- **One of my devices.** "All my devices", or one of them: it appears there at once if neod is open there, else the next time
  you open neod on it.
- **Someone else.** Makes a download link with the defaults (7 days, no password; **Change** sets both) and shows it with a QR
  code. For one file that is still uploading you get the link at once: whoever opens it early is told the file is still being
  uploaded. Several files become one link: neod copies them into one folder first, which needs the room for that copy and goes
  away with the link. A text cannot go by link. A link for a file that is still uploading ends when you stop the upload, or
  when the upload has not moved for 15 minutes.
- **Several people.** Makes a room that starts with what you put in. A file a guest sent cannot go into a room.

For several things, a link or a room is made only after a second press that says how many; adding to a link or room that
still waits asks for it again. A choice that waits behind a newer card has its own line with **Call it off**.

The X on the card closes it. What is uploaded stays in your list; an upload that is not finished is stopped. **Let someone send
me files**, under the box, makes a link that only takes files. An empty room is made with **New room**, under **Rooms** in the
list.

Without a public address the two choices for other people are off; **Set it up** leads to the setting.

## The list

Every row says who it is for and how far it got: waiting for one of your devices or arrived there, a link that was not opened,
opened or downloaded, a room and who is in it, a link to send you files and how many came in, and what guests sent. **All**,
**My devices**, **Links**, **Rooms** and **Received** filter it, and the search looks through names and texts. A link or room that
no longer works is folded away under **Ended**, where **Remove now** takes it off the list. "Opened, not downloaded" can also be
a chat app that fetched the link to draw its preview.

What a row offers depends on what it is: **Download** or **Copy**, **Share** (who is it for), **Keep**, **Copy link**,
**Open**, **Change**, and **Take back**. Where this network may only look at Drop, only what reads is offered.

**Take back** on a file also ends its own link. A link of several files holds its own copy: the question names it and takes it
back too, unless you untick that. If something new hands the file out by the time you press, nothing is removed and you are
asked again. A file taken back while the copy for a link is still being made stops that link.

When more than three files came through one link or into one room, the newest keeps its row and the rest are one row under it,
with **Show them** and **Download all** (one zip of the newest 5,000 files). Texts keep their own rows. A search shows what it
found, not folded.

## What Drop does

- **Between your devices.** Files, folders, text and pasted pictures go to neod and stay there until you take them back. Any
  signed-in device can fetch them later. **Share** with a device puts a prompt on that device right away if it has neod open; a
  device that is closed sees the item the next time it opens. Text is at most 64 KiB.
- **Share links.** A link anyone can open, without a login. It leads to one file or folder, or to a copy of several. "Share link" in the Files app first
  makes a frozen copy in Drop, so a link never points at a live path. It needs what downloading the same file needs (Files at
  "view" or "full" on the network you are on) and Drop at "full". A link ends on its own after 1 to 30 days (7 by default). It
  can have a password. A folder is zipped on the fly.
- **Upload links** ("Let someone send me files"). A link for guests to send files to you. The guest sees nothing else, not even
  what others sent. Each upload link has a size cap. What guests send lands in your list, marked as a guest item.
- **Rooms.** A live room behind a link. You and everyone who opens the link see everything that anybody posts, in real time. A room
  has a title, an expiry (1 to 30 days), an optional password and a size cap. **Open** on its row shows it from your side:
  who is here, what was sent, a box to send more, and **Copy link**, **Change** and **Close room** at the top.
- **Direct mode** (per room, off by default). When you turn it on, members may send a file straight from one browser to another,
  without neod in between. See "Direct mode" below.

A character that turns the reading direction in a file name is shown as a mark (a diamond with a question mark), so a name
cannot read as a different kind of file. A guest who asks for the name a room uses for you (such as "Owner" or "You") is marked
as a guest.

Your own items stay until you take them back. Guest items go away after 7 days unless you press **Keep**. What guests sent into a
room stays for 7 days after the room is closed or runs out; removing the ended room from your list takes it at once. A guest item
that an open link hands out, or that is still waiting for one of your devices, stays until then.

## An open link or room, later

While a link or room is open, neod can show you its address again, and you can change it: its name, its end date (1 to 30 days
from now), its password, the size limit, and for a room direct mode. The address stays the same. A new password ends what the old
one had opened: guests who are in have to open the link again and type the new one.

To show an address again, neod keeps it sealed under its own key (the one that protects the other secrets it stores). Only you see
it, signed in, on a network where Drop is at "full". neod does not give it to API keys or to the Assistant's tools. A backup of
neod holds it together with that key, so a restored neod can show it too. neod forgets it when the link is taken back, the room is closed, or either runs
out. A link or room made before neod kept addresses cannot be shown again.

A link or room that has ended leaves your list 30 days later, or at once when you remove it.

neod counts how often it sent the whole file of a link, and when last. It keeps nothing about who took it.

## Tell me when something is downloaded

Drop > Settings > Tell me has the switch **When something is downloaded**. It is off until you turn it on. Then your devices that get
push messages from neod say which link's file was downloaded, at most once an hour for each link and 20 times an hour in all. These
messages never go out by e-mail, are not sent later, and take nothing from the messages about backups. Rooms send none. A download
of your own through the link counts too, because neod does not know who opens a link.

## The public hostname

**Nothing is public until you publish a hostname.** Until then the public service answers nothing, Caddy sends no request to it,
and no link or room can be made ("Set up a public address first").

To publish: open Drop > Settings > Public address and choose a name. The default is `drop`, which makes `drop.<your base domain>`
through the Cloudflare tunnel. You need the base domain (Settings > Names & DNS) and the Cloudflare tunnel set up first. neod asks for
your password again if you signed in a while ago, and shows a warning that the name is public. There is **no Cloudflare Access
login** on this name: anyone on the internet can reach it. Only the links you make lead anywhere. Each has a long secret address,
and the panel and the rest of neod stay behind their own login. The panel's own names and cookies are never served on this name.

To remove it: Drop > Settings > Public address > **Remove the public address**. Every link stops working at once and the name is deleted from Cloudflare.
If you publish again, the links have new addresses.

Every failure looks the same to a guest: one neutral "Not available" page, whether the link is unknown, expired, revoked or wrong.
It names the reasons a link may not open, the same ones every time.

## What a guest sees

The guest pages say what is there, how large it is and until when it is there, with one button. A page to send files through says
so when everything has arrived, and offers to send more. In a room a guest sees who is there and what was sent, newest first. When
the password of a room changes while a guest is in it, the page says the room asks for its password again. A room with two or
more files has **Download all**: one zip of them, one at a time for each guest who entered the room.

A link to one picture or video shows it above the button: JPEG, PNG, GIF and WebP up to 25 MiB, MP4 and WebM of any size. neod tells
the type by the first bytes of the file, not by its name. Anything else, such as an SVG, a web page or a PDF, has only the button,
and so do folders and rooms. Showing a picture or video does not count as a download, and neither does saving it from the page itself:
your list then says "Opened, not downloaded".

Sending files and rooms need JavaScript; a page says so where it is off.

The pages are in German when the browser asks for German first, else in English. They load nothing from outside, and downloads and
the password form work without scripts.

## The iPhone Shortcut

On an iPhone the share menu cannot send to a web app, so Drop uses a Shortcut named "Send to neod Drop". On Android, Windows and
ChromeOS, where neod is installed as an app, neod appears in the share menu by itself.

1. Open Drop > Settings > iPhone Shortcut and make an **upload-only token**. It is shown once. Its lifetime is 1 year unless you
   pick another. (It is a token of the kind `drop-upload`: it is listed here and not in Settings > Keys & tokens.)
2. The page shows the steps to build the Shortcut: receive any input from the Share Sheet, "Get Contents of URL", method POST,
   request body Form, header `Authorization: Bearer <token>`, and a form field `file`, `text` or `url`.
3. The address is `https://<the panel's name>/api/drop/inbox`, on the LAN or over Tailscale. It is **not** served through the
   public tunnel, so the Shortcut works only on your own network or over Tailscale.

**A restore of neod ends this token** (as every API token): make a new one in Drop > Settings and put it into the Shortcut.

The token can only add things to Drop. It cannot read the history, use MCP or do anything else. Revoke it in Drop > Settings when the
phone is lost. One request carries at most 2,000,000,000 bytes and 50 files.

## Limits

| What | Limit |
|---|---|
| Space Drop may use (quota) | 50 GiB by default, you set it. Guests are refused when less than 10 % of the quota would stay free for you |
| Size cap of a room or an upload link | 2 GB by default, you set it for each |
| Life of a link or a room | 1 to 30 days, 7 by default |
| Guest items | 7 days, unless kept (in a room: 7 days after the room ends) |
| An unfinished upload | yours: removed after 24 hours. A guest's: when it gained less than 1 MiB (or less than what is left of it) in 15 minutes; one guest sends one file at a time |
| One upload chunk | up to 50 MiB, each with a SHA-256 (under Cloudflare's 100 MB request limit). Folders keep their relative paths |
| Password of a link or room | 12 to 512 characters |
| Wrong passwords | 5 per address in 15 minutes over all links and rooms, and 5 per address for one link or room. After a right one the guest has a 12-hour cookie for that link |
| Unknown or failed links | 20 per address in 15 minutes at the public service, then the address gets a 429 until the 15 minutes are over |
| Links and rooms opened | 600 per address in 15 minutes, then the same 429. The count of a link's openings is written at most once a minute |
| People in a room | 50 at once |
| Live streams | 3 per person (a page, and one that is still dying after a network change), 100 per room |
| Joins | 60 per address and room in 15 minutes |
| Room sockets | 60 open per address (an IPv6 guest counts as its whole /64). Each socket takes 10 messages a second, a message is at most 64 KiB, and a socket that is silent for 120 seconds is closed |
| Downloads open at once | 60 per address, 200 for all guests together; a whole room as a zip: 10 per address, 24 for all, and 120 begun per address in 15 minutes |
| Pictures and videos shown on a link's page | 6 requests open at once per guest and link, 24 for all guests together |
| Room feed | the newest 500 items; a room remembers the last 100 "sent directly" entries |

A venue's guests behind one address fit in these limits: the per-address numbers are above the 50 people a room holds.

## The two services

Drop runs as two systemd units. They are separate on purpose: the one that faces the internet holds nothing, and the one that touches
files cannot reach the network.

**neo-drop-public** (with **neo-drop-public.socket**) is the only part the internet reaches, through Cloudflare and Caddy.

- It serves the pages of links and rooms, and passes bytes between the guest and neod. It holds no database, no Drop file and no
  secret. Everything it knows comes from neod over `/run/neo-drop/api.sock`, which only the group `neo-drop` can open.
- Caddy dials `/run/neo-drop-public.sock`. That socket belongs to the user `neo-caddy`, mode 0600, and systemd hands it to the
  service. So Caddy is the only thing that can connect, and the guest's address (from Cloudflare's `Cf-Connecting-Ip`, written by
  Caddy into `X-Forwarded-For`) is believed only from that one peer.
- It runs as a throwaway user (`DynamicUser`) with no capabilities, a read-only file system and 256 MB of memory. `/mnt`, `/srv`,
  `/media` and `/var/lib` are hidden from it.
- **It cannot reach**: any IP address at all (not even neod at `127.0.0.1:8080`: `IPAddressDeny=any`, `RestrictAddressFamilies=AF_UNIX`,
  `PrivateNetwork=yes`); any socket of the host under `/run` except neod's Drop folder (no D-Bus, journald, libvirt, Docker or
  service-auth socket); the Drop files; the neod database; and the admin socket of Caddy.
- It can open `/run/neo-drop/api.sock` and nothing else of neod. neod may not start or stop this unit.

**neo-drop-files** is the confined process that does every file operation of Drop: write, read, copy, delete, zip.

- It runs as the user `neo`, but it sees only two folders: the Drop folder and the staging folder, bound in at `/drop/root` and
  `/drop/staging`. A link that somebody puts into the Drop folder on a NAS share can lead no further than those two folders.
- **It cannot reach**: the network (`PrivateNetwork=yes`, AF_UNIX only), other processes (`PrivatePIDs=yes`), neod's sockets, Docker,
  libvirt, `/etc/neo`, `/var/lib` and the other places where neod keeps secrets. It refuses to start if the folders it sees are not
  the ones neod recorded.
- neod restarts it when you change where Drop keeps its files.

If Drop keeps its files on a NAS share, neod does not encrypt them; Drop > Settings says so ("A NAS share is not encrypted by neod.").

**On a data disk.** Drop can keep its files on a data disk of this server ([disk.md](disk.md), "Data disks"), in its folder `neod/drop`. A disk
that is not encrypted has to be accepted with a tick in Drop > Settings. While the disk is away Drop is off: Drop says to you which disk is
missing, and a guest gets the same page as for a link that does not exist, with no word of a disk. A disk that Drop uses cannot be
stopped or ejected; choose another place first. When the disk is broken for good, set up again what else was on it first, in the order that
[disk.md](disk.md) gives under "When the disk is broken"; the last step, `sudo neo disks forget disk1 --yes`, takes it off the list, and Drop
asks for another place. A new disk at the place of the old one is not used by itself: choose it in Drop > Settings.

An upload needs room for itself on the data disk, and 2 GB more, because machines and apps may live there too. neod looks at that when the upload
starts and again before the file is written to the disk. A guest only reads that there is not enough room left in Drop.

## What verify.sh checks

`sudo bash install/verify.sh` (the installer runs it at the end too) checks, for Drop:

- both services and the socket are enabled and running;
- `neo-drop-public`: `DynamicUser=yes`, `ProtectSystem=strict`, no capabilities, `NoNewPrivileges=yes`, only the group `neo-drop`,
  `IPAddressDeny=any` with no `IPAddressAllow`, `RestrictAddressFamilies=AF_UNIX`, `PrivateNetwork=yes`;
- `neo-drop-public`: none of the test switches (`NEO_DROP_PUBLIC_PORT`, `NEO_DROP_ORIGIN_HTTP`, `NEO_DROP_PUBLIC_CHUNK_BYTES`) is set
  in its environment, and inside the unit `/run` holds only `neo-drop` and `systemd`;
- `/run/neo-drop-public.sock` is 0600 `neo-caddy:neo-caddy`;
- `/run/neo-drop` is `neo:neo-drop` mode 2710, and `api.sock` in it is 0660 `neo:neo-drop`;
- `neo-drop-files`: no capabilities, no network, its own PID namespace (it sees one process), nothing of neod's in `/run`, `/var/lib`
  and `/var/log`, an empty `/dev/shm`, and a syscall filter with no `keyctl` and no `process_vm_readv`;
- its socket has no bit for the group or others;
- the Drop folders are `0700 neo:neo` and the mount points are empty `0755 root:root`.

## Direct mode

When a room allows direct mode, two browsers connect to each other with WebRTC and the file goes between them, not through neod.
Nothing is stored on the NUC. They find each other through Cloudflare's public STUN server (`stun.cloudflare.com:3478`).

**Direct mode reveals each side's internet address to the other.** The other person's browser sees your public IP address (and
yours sees theirs), because that is how a direct connection works. For the same reason it works only when both sides can reach each
other; there is no relay. Turn it on only for rooms where you trust the people. If no direct path comes up within 15 seconds, the
sender is asked whether to send through the NUC instead. A direct transfer never fails silently.
