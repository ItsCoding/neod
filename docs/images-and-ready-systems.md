# Images and ready systems

A machine does not have to be installed from an ISO file. It can also be made from a **ready system** (Debian, Ubuntu and others, from
their makers), or from a **disk image**: the disk of another virtual machine, or one you made from a machine of your own.

All of it is in **Machines > Disk image library**, which has three tabs: **ISO files**, **Disk images** and **Ready systems**. With a second
box the library shows the files of both ([One image library for both boxes](second-box.md#one-image-library-for-both-boxes)).

## A machine from a ready system

1. **Machines > New machine**, source **Ready system**, and pick one. If it is not in the library yet, press **Download** there; the
   wizard goes on as soon as it has arrived.
2. **Hardware**: the name of the machine is also the name it has in your network.
3. **First start**: the name you sign in with, and an SSH key, a password, or both.
4. **Disk**: not smaller than the disk in the image; the system takes all of it by itself.

| You give | Signing in |
| --- | --- |
| A key | Over SSH with the key. `sudo` asks for no password. The console has no sign-in |
| A password | At the console and over SSH with the password. `sudo` asks for it |
| Both | Over SSH with the key only. The password is for the console and for `sudo` |

The key can be one neod keeps (Settings > Keys & tokens), so that you can sign in from neod, or the public key of your own computer.
Never paste a private key; the page refuses one.

**Install the guest agent** is on: it tells neod the address of the machine and when the first start is done. The machine downloads it
from the servers of its maker. Without the internet in the machine, leave it off.

### Where they come from

| System | From | How it is checked |
| --- | --- | --- |
| Debian 13 and 12 | `cloud.debian.org` | The checksum from the same server, over https. Debian signs none for these images |
| Ubuntu 26.04 and 24.04 LTS | `cloud-images.ubuntu.com` | The checksum, signed by the maker |
| AlmaLinux 9 | `repo.almalinux.org` | The checksum, signed by the maker |
| Rocky Linux 9 | `dl.rockylinux.org` | The checksum, signed by the maker |

A file that does not fit its checksum, or whose signature is missing or wrong, does not get into the library. neod asks these servers
only when you press **Download** or **Get the newest**, and always gets the newest build. The list says how old the maker's list was the
last time. Older builds stay under Disk images until you delete them. Without the feature `machines.iso-url` there are no ready systems.

## The first start

Until a new system has made its user, its page says **It waits for its first start** or **This is its first start**. neod has put a small
CD into a drive of the machine, with the user, the key and what is needed to check the password (never the password itself). As soon
as one of these is true, neod deletes that CD and puts one without any of it in its place:

- the guest agent says that the first start is done;
- the machine has run for 15 minutes;
- the machine is off again after it ran for two minutes or more.

**Snapshots, copies, images, backups and moves wait until then.** They would keep that CD, or copy a system that has no user yet.

A machine that was started ten times and went off each time within two minutes is not waited for any longer: its page says that the
first start did not work.

**End the first start** does it now. If the machine has not read the CD yet, the user is not made and nobody can sign in; if you can sign
in already, nothing is lost. When the machine holds on to its drive, neod says so: shut it down and try again.

After that the details of the machine show the name to sign in with. "Set up. The machine has not confirmed it" means that the machine
had everything it needs but no guest agent told neod about it: try to sign in. The second CD stays in the drive; leave it there, because
without it some systems take themselves for new ones and make new SSH keys.

## Disk images

**Add image** takes a file from your computer, or fetches one from a web address, with the checksum from the download page if there is
one. QCOW2, RAW (also `.img`), VMDK and VHDX are possible, also packed as `.xz`. For each image the tab shows:

- **Disk size**: how large the disk in it is. A machine made from it gets at least that.
- **Really used**: what the file takes in the library.
- **Format**, or "Not checked yet" for a file from before neod checked them, and "Compressed, checked when used".
- **Machines made from it.** They are full copies: deleting the image does not touch them.

neod reads the head of every image before anything else opens it, and refuses one that names other files, is encrypted or is only the
part that changed since another disk.

A **link** (a file that only points to another one) is never used as an image, and neither is a file in a folder that is a link: on a
share, whoever can write to it could point it at a file of the server. The list shows a link without a size, and neod says so when you try
to use it. Images on a share are read by neod's own account, so that account has to be allowed to read them.

The library's own folder may be a link, to a larger disk for example: only root can make it one. When a machine starts, neod looks at its
discs once more. A disc that is a link keeps the machine off; one that neod cannot look at (no permission, a share that does not answer) is
written to the log, and the machine starts.

In the wizard, **Import a disk image** asks two more things for a Linux system:

- **Set up a user at the first start.** Only images made for it can do this (their makers call them cloud images). Leave it off for the
  disk of a machine that already has its users.
- **Give it its own identity**, see below. It is on for an image that was made from one of your machines.

## Make an image of a machine

On the page of the machine: the menu, **Make an image**. The machine has to be off, and stays as it is.

**Everything on the disk is in the image:** users and what checks their passwords, SSH keys, tokens, saved sign-ins, files and the history
of the shell. Every machine made from it has them, and so does everybody who gets the file. Remove what they must not have first.

The dialog shows a command to run in the machine right before you shut it down, so that machines made from the image start as new ones.
It removes no users, keys or files.

## Copies and their identity

A copy of a machine is the same machine to everybody else: the same name, machine ID and SSH host keys, and often the same address.
**Give it its own identity** changes that at the first start of the copy. It is on for clones of Linux machines and for images made from
one of your machines.

Start the copy while the first machine is off: until its first start is through, both answer with the same keys. That ends by itself, at
the latest when the copy has run for 15 minutes. neod looks at it for a day more, so what its page says can still change.

Where neod cannot do it (Windows, a system without a guest agent, or one whose agent takes no commands, as on AlmaLinux and Rocky Linux),
the page of the copy says why and shows the commands to run in it. Press **Done** there afterwards.

A machine **restored** from a backup as a new one goes on as the old one, because that is usually gone. If it is still there, tick
that in the restore dialog.
