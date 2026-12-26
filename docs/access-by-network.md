# Access by network

**Settings > Access by network** sets one level per app for each of the three networks: your home network, Tailscale and the
Internet. The levels are **Hidden**, **View only** and **Full**. A browser gets in once signing in is switched on for its
network; an API token follows the levels whether it is on or not. The server checks the level with every call.

## Starting points

The top of the page offers two presets. Picking one only fills the form, and Save stores it.

- **Home only:** every app is full on your home network and hidden from Tailscale and the Internet. Signing in is off for both.
- **Home + Tailscale** (recommended, and what a new installation has): from Tailscale every app is full, except Docker,
  Virtual machines, Publishing and names, and Settings and system, which are view only. Signing in from the Internet is off;
  its column has Files and Drop at full and hides the rest.

Neither changes the sign-in rule of your home network or the extra LAN ranges. Both leave Settings below full away from home,
so they are saved from the home network.

## What view gives

View only is for looking. The pages of the app open and nothing of it can be changed. Full access is needed for:

- the texts of a stack: compose files, revisions, what gets deployed, file differences and deploy hooks
- the values of variables and build arguments (their names are shown)
- the commands of terminal quick starts and of another server's backup
- the Tailscale login link
- what a shell shows: terminal and console screens, histories and clipboards
- downloads of machine disks, exports, volume files, backups and Memory's export from the pages of those apps

A value that is not shown is never written back: when a page that was loaded at view only is saved later, it is asked to
reload, or the stored value is kept.

A job says of a stack no more than the stack's pages do, and a job of an app that is hidden says only its kind and state.

Signing in, approving a new browser and your desktop layout go by their own rules
(see [approving a new browser](browser-approval.md)).

### Files goes by its own level

Files opens this server as the login user sees it, and the folders of stacks, disk images and shares. **Whoever may look at
Files can read what stands in them**, compose files, `.env` files and whole disks among it, whatever the level of Docker or
Virtual machines. The Files tabs of stacks and image projects go by the level of Files too. Where Terminals and consoles is not
hidden, Files also opens the files inside machines and saved servers. To keep those files from a network, set Files to Hidden
there.

### Readable at view only

Logs (of containers, machines, the Cloudflare tunnel and jobs), the running processes with their command lines, notes,
Assistant chats and Memory are what these apps show, and are readable at view only with whatever they contain. In the process
list the values of build arguments and the script of a deploy hook are masked; the programs a hook starts are listed like any
other. The commands of terminal quick starts and of another server's backup are listed too while they run.

## What is open when a level changes

A saved change reaches open pages within a second or two: what a network may still do goes on without a break, and what it may
no longer do ends, while a shell or an Assistant run that was started goes on and only the watching of it stops. Live views come
back by themselves once the level is raised again, but an app that is set to Hidden closes, with anything typed there and not
saved. Cancelling a job takes full access to the app the job belongs to (to Settings for a job of no app).
