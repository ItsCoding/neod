# Processes: what is measured and what is kept

The process overview (Activity) looks at the processes of this server: what they read, write, use of the network and
have open on the NAS shares. It reads kernel tables only; nothing on a share is opened or listed, so the NAS is not
asked.

## The list (Activity › Processes)

One row per process, renewed every 3 s while the tab is on screen. A hidden tab, a minimised window or another app in
front on a phone asks for nothing.

| Column | What it says |
|---|---|
| **Read** | What the process made this server fetch from a disk or the NAS. Reads answered from memory do not count. |
| **Write** | What the process wrote, counted when it wrote it. The disk or the NAS may get it about half a minute later. |
| **Network** | Data sent and received. An app with its own network has one total; a program of the host counts TCP only (below). |
| **NAS** | The shares the process had files or folders open on when neod last looked, and how many. |

Read and Write can include programs a process started that have ended. **"–" means less than 500 B (nothing included)
or not known**; the list does not tell the two apart.

- **Order by** disk use (read and write together, the default), Read, Write, Network, CPU, Memory or name; a click on a
  column header does the same and a second click turns it. In a window narrower than 1240 px CPU and Memory are not
  columns: the order and the details have them.
- **Search** looks at the program's name, its command line, user, app and shares. The filters show who is using the NAS,
  reading or writing, or using the network.
- **The order holds** while the pointer is over the list, the keyboard focus is in it, a finger touches it (and 3 s
  after) or a process's details are open. The values go on changing, new processes come in at the bottom and one that
  was there when the order began to hold and has ended stays, dimmed. Let go, the list is ordered again. Closing the
  details puts the keyboard focus back on their row, or on the nearest one when that process has ended.
- **What neod did not see is said as not known.** When the last look could not read every process, an empty "Open on the
  NAS" does not say that nothing is open. A list that does not have every process says so and calls none of the missing
  ones ended. The first list after the tab opens can be from before neod looked at open files: with none in it, neod
  says that it is taking its first look, not that nothing is open.
- **Group by app** adds up the processes of one stack, virtual machine or service, of the host's own programs and of the
  kernel. Choose an app to see its processes.
- **A process that shares its network** with others of its container has no network number of its own: turn on Group by
  app.
- The row **Kernel** stands for all kernel threads. What a program writes to the NAS is counted for the program, not
  there.

**Choose a process** to see its user, when it started, its command line and what it has open on the NAS: at most 5 files
and folders, each with its path in the share, and the path the app sees when that differs. **In use** marks a file whose
read or write position moved since the last look (reads from memory move it too). Where neod cannot tell where a folder
comes from, the path is the one the app sees; a file that was deleted while open has no name any more.

The Activity window opens wide enough for all columns where the screen allows it (a screen about 1,370 px wide or more).
On a phone and in a narrow window the list is cards, ordered by the select beside the search field.

## The NAS: is this server using it, and which program

**The line above the list** says whether this server moves data on a NAS share, only lists folders or checks files
there, or does not use it, and names a program when neod has one: **likely** or **possibly**. Choose it to open the NAS
part. It looks at the last 6 s and is not there without a share.

**Activity › Processes › NAS** gives that answer as a sentence, then one card per share: bytes and requests per second,
the kinds of requests, and who has files or folders open there, with what each read and wrote **on all disks and shares
together** (the kernel does not count that per share). The programs on a card keep their places while you work with the
cards, as the list does; one that has left in that time stays, dimmed, with "–".

| Badge | When it is given |
|---|---|
| **Likely cause** | Has a file open on the share, and what it read or wrote, or how far its position in a file moved, fits the share's traffic better than any other program. |
| **Possible cause** | Has a file open there and also read or wrote, but it fits less well. |
| **Has files open** | Keeps a file or folder open there. This alone does not mean it causes traffic. |

Which program caused a share's traffic is worked out, never measured. When neod cannot tell, it says why and names
nobody: no process has a file open there; none of those with one read or wrote; what they read or wrote does not fit; or
neod could not see everything just now. While the process list is old or not available, no program is named. Requests
without data (folder listings, file checks) are never blamed on a program: who has files open is said, not who sent them.

A share that is **not mounted** says so: nothing reaches the NAS through it. neod's own share check, once a minute, is not
counted as use.

## The History: what happened last night

**Activity › Processes › History** shows the last hour, the last 24 hours (the default) or the last 7 days, in the
server's time zone.

**The chart** has one bar per 1, 5 or 20 minutes (on a phone 2, 30 or 180, so that a bar can be tapped; a bar is an
average, so peaks look lower there). It shows what this server moved on the NAS, in MB/s, stacked by share, with what
its own drives did as a line; or, with **Requests**, how many requests it sent per minute, which also shows work that
moves no data.

| In the chart | What it means |
|---|---|
| solid | neod has a likely or possible program for those minutes, or the requests were its own share check |
| **Not named** (hatched) | neod looked at everything and no program with a file open on the share fits |
| **Not known** (dotted) | nobody is named, and neod could not look at every process or open file then |
| **Not recorded** (grey) | more than half of the bar was not recorded, or the share counters could not be read. It is not quiet: nothing is known |

A bar that is drawn although not all of its time was seen says **Seen only in part** when pointed at: its rates are
over what was seen.

**Choose a time** by dragging across the chart, or by tapping a bar; with the keyboard the arrows move, Shift with an
arrow widens and Enter chooses. **Show the whole range** undoes it. Choosing a range again makes it end now; the part
does not renew itself, so after a while the oldest bars of the 7 days can be older than what is still kept, and neod
says that instead.

**Under the chart** stands one sentence about the chosen time. When neod did not see all of that time (minutes were not
recorded, or the share counters could not be read), the sentence starts **In what was recorded from …**
and says nothing about the rest. Then:

- what was not seen of it (minutes that were not recorded, counters or processes that could not be read);
- **Likely cause**: the program that was likely in the minutes with the most bytes of a share. It is named only when
  those minutes hold at least a quarter of the share's bytes in the chosen time, so one minute does not explain a week;
- **Not named** and **Not known**: the bytes of a share in the minutes for which nobody is named, as in the chart;
- a share without data but with at least 1,000 requests beyond neod's own: a program went through folders (a library
  scan, an index, a backup looking for changes). The programs that had files open there are listed; requests alone do
  not show which of them sent them;
- each share's bytes and requests, neod's own checks among them;
- **Biggest users**: programs with files open on a share first, then by disk and network. A share's badge there is the
  strongest the program had on it in any minute of the chosen time; where the lines above do not name the program for
  that share, the badge says for how many minutes (**Likely cause for 1 minute**). Open a row for the number of
  minutes it was among the biggest and the files seen. neod keeps the 10 biggest users of each minute, and up to 5 more
  with files on a moving share, so a small program can be missing from a busy minute.

## How to find what keeps the NAS busy

1. **Is it this server at all?** Open **NAS**, or for an earlier time **History**, and choose the minutes in which the
   NAS was heard. "This server did not use the NAS" or "only neod's own share check" means the work came from the NAS
   itself (indexing, scrubbing, its own apps) or from another device. neod cannot see either. In the History this holds
   for the whole time only when the sentence starts with "From": after "In what was recorded" this server may still have
   used the NAS in the part neod did not see.
2. **Data or only requests?** Switch the chart to **Requests**. Many requests without data are a program going through
   folders.
3. **Which share?** The colours and the lines under the sentence say it.
4. **Which program?** A **likely** name is the best lead. With **Possible cause**, **Not named** or **Not known**, look
   at **Biggest users** and the files seen, and watch the **NAS** part when it happens again: live, neod looks every few
   seconds.
5. **Stop or move it** where it is managed (Docker, Machines, Backups). This screen changes nothing.

## What neod cannot see

- **Which program caused a share's traffic** is never measured. The kernel counts a process's bytes over all drives and
  shares together, and a share's bytes over all programs; neod joins the two through the files held open.
- A file opened and closed between two looks, a file only mapped into memory, and which of several open files the bytes
  belong to.
- What a program that ran for less than a look did on its own: it shows on the program that started it.
- Listing folders and checking files is not counted for any process.
- What a program writes reaches the NAS up to about half a minute later.
- NFS or SMB shares that neod did not mount, and what other devices send to the NAS.
- UDP, and connections that opened and closed between two looks (see "Network per program").

## Command lines

The live list shows a process's command line, at most 200 characters. **Secrets that neod recognises are masked**: the
usual option names and `NAME=value` words, addresses with a password, well-known token formats, the secret options of a
number of programs, and some programs whose arguments are hidden as a whole. It is not a promise: a secret that a program
neod does not know takes as a plain argument stays readable. Only the first 1,024 characters are looked at.

Reading a command line, or a process's disk counters, can wait while that process is busy with a file of a NAS that does
not answer. neod then lists the process without them, with its user and app. The wait ends when the NAS answers; for a
share that was removed while its NAS was away, it may last until the server restarts. Only a few reads can wait at once,
2 of command lines and 8 of disk counters: with all of them taken, no further read of that kind is made until one comes
back.

While disk counters are held up like this:

- what the process reads and writes in that time is not counted for it, and it is never called the likely cause of a
  share's traffic;
- programs whose counters were read can still be called likely, but not for traffic that a file the held-up process has
  open could carry;
- the history marks those minutes as incomplete, and where nobody can be named for a share, neod says that it could not
  look at everything, not that nobody did it.

## Network per program

A container with its own network and a virtual machine have exact totals. A program in the host's network (also a
container on the host's network) counts **TCP only**: neod lists the host's TCP sockets with `ss` at every look, and the
root helper says which process holds one.

- Not counted: UDP (Tailscale's own tunnel, DNS, QUIC) and a connection that opened and closed between two looks.
- The helper is asked whose a socket is once sockets nobody is known for moved 64 KiB between two looks.
- While it cannot tell whose 64 KiB or more of moved bytes are (it could not look at every process in time), no program
  gets a number. It is then not asked again for a minute. In the history such looks are left out, so a figure can be low.
- A number can be lower than the truth without any mark. Under 64 KiB of unknown sockets together is given to nobody, so
  a program that moves little may show no number. So is what a connection moved that no process held when the helper
  looked; while it keeps moving, the helper is asked again after a minute.
- A connection held by several processes counts for the youngest one: a shell or helper that a server started and that
  holds the server's connection too gets all of it.
- A program with a network of its own, other than a container or virtual machine with exact totals, shows no number
  (for example a service with a private network, or a container that joins another container's network).
- Traffic inside the server counts on both ends: Caddy and neod, or `docker-proxy` and its container.
- The kernel's own connection to the NAS belongs to no process: it is the row **NFS client (kernel)**.
- Addresses of connections are not shown, not stored and not logged.

## The history: what is kept, and for how long

neod records without a switch for as long as the feature `activity` is on. Everything is kept **7 days**, then removed.

For each minute:

- that the minute was recorded, how many seconds of it were measured, for how many of them the share counters and the
  processes could be read, whether everything could be looked at, and what the server's drives read and wrote;
- for each share that had any request: bytes, requests, neod's own checks, whether somebody could be named, and whether
  neod could look at every process and open file then. "Nobody" and "could not look" are kept apart;
- at most 15 programs: the 10 that used the most disk and network, and up to 5 more that had files open on a share
  that moved. For each: app, program name, number of processes, bytes, CPU time, **a short form of the command line**
  (see below) and the **names of up to 5 files** it had open on each share. The kernel's connection to the NAS is one of
  these programs in a minute in which it moved 64 KiB or more. No more of a command line than the short form is stored.

The short form is the program, masked, at most 80 characters in all. The first argument follows it in two cases only:

- it is the path of a script (a name ending in `.py`, `.sh`, `.js` and the like);
- it is a plain word (lower-case letters and hyphens, at most 20 characters), and the program is one of these, which take
  a sub-command there: `docker`, `podman`, `nerdctl`, `buildah`, `skopeo`, `helm`, `oras`, `crane`, `git`, `restic`,
  `borg`, `rclone`, `kopia`, `tailscale`, `cloudflared`, `caddy`, `ngrok`, `apt`, `apt-get`, `dpkg`, `npm`, `pnpm`,
  `node`, `python`, `python3`, `systemctl`, `zfs`, `zpool`, `btrfs`, `virsh`.

Even then it is the program alone when an option without `=` stands before the argument, when the program runs another one
(`sudo`, `env`, `nice`, `timeout`, `tini` and the like) or takes an address (`curl`, `wget` and the like), or when the
masking would change the argument. A secret that looks like one of the two cases, for example one whose name ends like a
script's, would be stored.

The minute that is being recorded is lost when neod stops.

The stored arguments and file names are personal data. They are shown only to the owner signed in to the panel (not to API
tokens or the Assistant), are written to no log, and names of deleted files and the NAS address are not stored.

- **Where:** neod's database, `/var/lib/neo/neo.db`.
- **neod's own backup** contains that database. A backup holds the history as it was when the backup was made, until
  the backup itself is removed by its retention.
- **Removal:** rows older than 7 days are removed at the start and every hour, also when the feature `activity` has
  been switched off since they were recorded. Removed rows are overwritten in the database file. Rows more than a day
  in the future, left by a clock that was ahead, go too. After the clock was set by more than an hour, one removal is
  left out, never two in a row (a server that is often suspended looks the same to neod).
- **After going back to an older neod** that has no process history, nothing removes these rows: they stay in the
  database and in new backups until the next upgrade. To remove them yourself, stop neod and run on its database:
  `DELETE FROM process_recorded; DELETE FROM share_minute; DELETE FROM process_minute;`
- **Size:** about 40 MB in an ordinary week with 40 containers; about 250 MB if every row of a week were as full as it
  can be.

## A second box

The first box follows the processes of a second box as it follows its own, over the connection it already holds
(`docs/second-box.md`, "Activity of a second box").

- **What leaves the box.** What its own `neo-helper` reads from the kernel: per process its ids, name, CPU time, memory
  and disk bytes, and for those that are described the user, the unit or container and the command line. **The command
  line is masked on the box** (see "Command lines") before it leaves it. Of the TCP connections only a number, the bytes
  and no address. Nothing of this is written to a log, on either computer.
- **At most 4,000 processes** of a box are followed: of more, the ones that used the most CPU time, and the list says
  that it is cut and how many there are; so on a box with more, a process started just now is not listed, however much
  disk it moves, until it has used more CPU time than the 4,000th, and while the list is cut a new process counts
  nothing at the first look that lists it. A minute adds up at most 8,000, the first to come. A box says for itself
  what its processes are, and this bounds what the first box spends and keeps on it.
- **What is recorded.** The same minutes as for this server, with the same short form of the command line, in tables of
  their own on the first box, for 7 days. The box stores none of it. While a box is away nothing is recorded.
- **No NAS part.** The panel mounts no shares on a box, so there is no answer about them, no shares and no file names.
- **In the panel.** The box chips of Activity choose whose processes are listed. For a box that is away there is no live
  list, only what was recorded before.
- **Audit.** What is written to the audit log for this server (opening the list, and each reading of who used the most)
  is written for a box too, with the box's name.
- **Removing the box** removes what was recorded about it.
- **After going back to an older neod** that does not know second boxes here, nothing removes these rows. To remove them
  yourself, stop neod and run on its database: `DELETE FROM process_box_recorded; DELETE FROM process_box_minute;
  DELETE FROM activity_box_sample; DELETE FROM activity_box_metric;`

## Disk use

**Activity › Disk use** says which app read and wrote how much on the drives: today, in the last 7 days and in the last 30, for
this server and for each other box. It looks back over stored days; the Processes list above it is live.

- **What is counted.** Once a minute neod reads the kernel's counters of every control group and of every drive, without root,
  and adds the difference to the sum of the day. What is written and read on the drives of one computer is added together; NAS
  shares are not drives of it and are not counted. On an encrypted disk, writes are taken from the encryption layer, as the
  kernel no longer says there who wrote.
- **From when.** Counting starts when the version with this page is installed, and on a box when it first answers: nothing
  from before is shown. A restart of neod or of the computer loses nothing that was stored (every ten minutes, at midnight and
  at a stop). While there is less than a day of numbers, the page says since when. 30 days and today are kept.
- **The rows.** A machine; a stack, which opens to its containers; a container without a stack; neod itself, which opens to its
  units; a program of the host. An app that was removed keeps its days under the name it had. neod sees a machine only as a
  whole, so its row leads to its terminal.
  Pulling an image and copying files into one is done by Docker itself and shows as `docker` or `containerd`.
- **The rows that are not one app.** **Ended containers and builds**: what containers and image builds that have finished read
  and wrote; an ending container's last minute lands here. **Other programs of the host**: a computer whose services have no
  counter of their own counts them together. **Not from one app**: what the drives did beyond all control groups, such as the
  file system's own notes; a stopping machine's last minute lands here.
- **Small ones.** The five rows that wrote the most are always listed. Further rows that read and wrote under 0.1 GB each
  are one line, which names them. All lines together add up to "All together".
- **A box that does not answer** (or runs another release, while it is being updated) shows the stored numbers and until when
  they go. What it did meanwhile is added when it answers again, unless it was also restarted before that.
- **Storage.** The sums are neod's own data in its database (`/var/lib/neo`): the day, the box, the names of the app and its
  container or unit, and the bytes. They are shown to the owner signed in to the panel, not to API tokens or the Assistant.
  Removing a box removes its rows.
- **Who may open it.** As the rest of Activity (the Activity row of the network access policy). With the feature `activity`
  off there is no page; counting goes on, for the drives.

