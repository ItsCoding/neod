# Processes: what is measured and what is kept

The process overview (Activity) looks at the processes of this server: what they read, write, use of the network and
have open on the NAS shares. It reads kernel tables only; nothing on a share is opened or listed, so the NAS is not
asked.

## Network per program

A container with its own network and a virtual machine have exact totals. A program in the host's network (also a
container on the host's network) counts **TCP only**: neod lists the host's TCP sockets with `ss` at every look, and the
root helper says which process holds one.

- Not counted: UDP (Tailscale's own tunnel, DNS, QUIC) and a connection that opened and closed between two looks.
- The helper is asked whose a socket is once sockets nobody is known for moved 64 KiB between two looks. A program that
  moves less than that may show no number.
- While it cannot tell whose some moved bytes are (it could not look at every process in time), no program gets a number.
- The kernel's own connection to the NAS belongs to no process: it is the row **NFS client (kernel)**.
- Addresses of connections are not shown, not stored and not logged.

## The history: what is kept, and for how long

neod records without a switch for as long as the feature `activity` is on. Everything is kept **7 days**, then removed.

For each minute:

- that the minute was recorded, how many seconds of it were measured, and what the server's drives read and wrote;
- for each share that had any request: bytes, requests, neod's own checks and whether somebody could be named;
- at most 15 programs: the 10 that used the most disk and network, and up to 5 more that had files open on a share
  that moved. For each: app, program name, number of processes, bytes, CPU time, the **command line** (masked as the
  live list shows it, at most 200 characters) and the **names of up to 5 files** it had open on each share. The
  kernel's connection to the NAS is one of these programs in a minute in which it moved 64 KiB or more.

Command lines and file names are personal data. They are shown only to the owner signed in to the panel (not to API
tokens or the Assistant), are written to no log, and names of deleted files and the NAS address are not stored.

- **Where:** neod's database, `/var/lib/neo/neo.db`.
- **neod's own backup** contains that database. A backup holds the history as it was when the backup was made, until
  the backup itself is removed by its retention.
- **Removal:** rows older than 7 days are removed at the start and every hour, also when the feature `activity` has
  been switched off since they were recorded. Removed rows are overwritten in the database file.
- **Size:** about 40 MB in an ordinary week with 40 containers; about 250 MB if every row of a week were as full as it
  can be.
