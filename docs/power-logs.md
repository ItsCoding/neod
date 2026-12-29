# Power, services and logs

**Settings > Power & services** restarts and shuts down this server and a second box, and shows how neod's own services are.
**Settings > Logs & audit** shows the log of the system and the list of who did what. With a second box a switch at the top of both
pages says which computer they are about; the box is in the address, so a reload or a copied link shows it again.

Nothing of this is open to an API token or to the Assistant.

## Restart and shut down

The card **Power** says since when the computer is on and, for this server, whether a restart is needed after updates. neod does not
know that of a second box.

**Restart…** and **Shut down…** open a dialog that says, in this order:

1. where you are, and what that means for getting the computer back;
2. on an encrypted server, that it waits for its password at the start, and how to type it from where you are (below);
3. what is in the way, if anything is. The button does nothing until that is over;
4. what stops: machines, containers, jobs, open terminals; and what comes back by itself.

Then you type the name of the computer, and neod asks for your password or passkey.

**What is in the way.** A restore, a move of a machine or of data, work on a disk, a deployment, an update of neod or of packages
(Debian's own daily updates too), a hardware check. Cut in the middle they would leave something half done.

**What is ended first.** Backups, exports and the building of an image are ended cleanly, for which neod waits up to two minutes.
What is scheduled, such as a backup, runs again at its next time; an export or an image you start again yourself. Scans, downloads and the like end with the computer.

**What happens then.** The server does it, not your browser: you can close the page. Backups end, machines shut down (after three
minutes whatever is still on is switched off), then the computer is told. Until that moment **Cancel** stops it, and **Start the
machines again** starts exactly the machines that were stopped. **Do not wait…** takes the power from the machines that are still
shutting down; what they have not saved is lost.

While this server is away a cover lies over the page. It goes by itself when neod answers again. If the server does not come back
within five minutes the cover says what to check.

### From outside your home

After a shutdown nobody can switch the server on from afar. So a shutdown over Tailscale or the Internet needs four things: you see a
red warning that names the network and your address, you tick that someone can press the power button, you type the name, and you
confirm with your password. By default Settings can only be looked at from there; you have to allow more in **Settings > Access by
network** first.

neod goes by the address you come from. With an address of your home network it takes you to be at home, asks for no tick, and says so
in the dialog. A VPN into your home network or a Tailscale subnet router can make that wrong: then make sure yourself that someone can
get to the computer.

### An encrypted server

It stops at its start and waits for the password of its system disk. Until you type it, nothing runs: no machine, no app, no backup, no
names.

| Where you are | How you unlock it |
|---|---|
| Home network | the unlock page at the panel's usual address, ssh on the unlock port if a key was set up, or the server's own screen |
| Tailscale, with an unlock device | only through the device `<server>-unlock`; you tick that you have the password with you |
| Tailscale, without one | not from there: you tick that someone can unlock it at home |
| Internet | not possible, so a restart is refused there |

The cover makes way for the unlock page as soon as that answers. If you opened the panel at an address like
`http://192.168.1.20:8080`, nothing answers there while the server is locked: use the address that the cover names. See
`docs/encrypted-state.md`.

### A second box

It works in the same way, and this server stays on: its card shows how far the restart is and when the box is back. If the box has not come
back after ten minutes, Home says so. A box you shut down raises nothing until it answers again; its card offers **Wake**, which works if its
network card allows that. neod cannot type the password of a box with an encrypted system disk: someone has to do that at its screen.

If both need a restart, restart the box first and wait until it is back. While this server is away nobody watches the box or can
steer it.

## Services

| State | What it means |
|---|---|
| Running | it runs, or waits to be asked for something |
| Has problems | it runs, but was started again several times or takes long to start |
| Not running | it should run and does not; Home says so too, and after two minutes you get a message |
| Restarting | a restart was asked for, and neod waits to see it run again |
| Switched off | it is not in use |
| Not known | the computer does not answer, or the service does not run and neod cannot tell whether it should; that raises no alarm |

**Restart…** says first what stops for a moment. It takes no password. neod looks at the service afterwards and says whether it runs
again. A restart of neod itself or of the root helper is refused while an update, a restore or work on a disk is under way.

Docker and the service for the machines are only shown: a restart of theirs would stop your apps or machines.

The messages are switched in **Settings > Notifications**, card **Services**.

## The system log

The log is what the computer's system and services write (the journal of systemd). It stays on that computer: neod reads it when you
look, and stores nothing of it.

- **From, How serious, Time:** at first neod's own services, warnings and errors, of the last 24 hours. **Show log** beside a service
  shows that service in the last hour, with less serious lines too.
- **Search** finds plain text in what the page shows. A long log is searched in steps, one after the other by itself: the
  page says how far it has looked back, shows what it finds at once, and **Stop** ends it. It also stops when 200 lines were found,
  after three minutes, and when you leave the page or it is hidden; **Go on looking** continues from there. A search covers at most seven days, or one start of the computer.
- **Live** adds new lines by itself, for 15 minutes at a time and only while you look. Several windows with the same log share one
  reading.
- **Download** saves the lines on the page.

**Before you give a log to anybody, read it.** Values that look like passwords, keys or sign-in links are hidden before they leave the
root helper, and the line says so. That cannot catch everything, and names of people, files and devices stay visible.

A network that may only look at Settings shows neither the log nor the list below.

## Who did what

neod writes down sign-ins, changes and refusals: when, who (you, an API token, the Assistant or neod itself), what, and from which
address. It is one list for all computers. Filter it by time, kind, person, box, failures or a word; click an entry for all of it.

**Save a copy…** makes a table (CSV) or JSON lines of what the filter shows, at most 20,000 entries. That a copy was made is written
down as well.

Entries are kept for one year. You can choose 90 days, one, two or five years; a shorter time deletes the older entries within a day,
so it takes your password. After the update that brought this page, nothing is deleted for seven days, and the page says from when on
and how many entries go, so that you can choose a longer time first. There are never more than 500,000 entries. They cannot be changed or deleted one by one.

This is an overview for you, not proof against somebody who controls the server: whoever has root there can change it.

## If something does not work

- **"The root helper does not answer":** restart, shutdown and the log need it. On the server, run
  `sudo systemctl status neo-helper.socket`.
- **neod does not come back:** on the server, run `sudo systemctl status neo` and `sudo journalctl -u neo -n 50`.
- **"It is still on" after a restart or shutdown:** the system did not do what it was told. The machines that were stopped are started
  again; `sudo journalctl -b -n 100` on that computer says more.
