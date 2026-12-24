# Approving risky stack settings

Some Compose settings amount to control of the whole server: host networking, privileged mode, devices, folders of the server,
the Docker socket. neod deploys a stack with such a setting only after you have allowed it, and only you can: the Assistant and
MCP clients cannot approve anything.

## What stays allowed

What you allowed for a stack stays allowed while it is unchanged. When a later change adds something, the dialog asks for a tick
on the new setting only and lists what is already allowed below it. The deploy then runs with both.

A tick counts for what was shown with it. A setting that turns up between the dialog and the deploy (the file, a variable or a
file of the stack changed meanwhile) waits for you on the stack's page. An app from the store that changed in the store since you
looked at it is not installed until you have looked again.

A seccomp profile read from a file is judged by what it holds. Compose takes every `seccomp:` value but `unconfined` and `builtin`
for the name of a file, so neod does too; a profile written out in the compose file is refused, as is a name that starts with `~`.
A file that cannot be read, or is larger than 1 MB, is refused; for
a stack on a second server any profile file is refused for now. It is judged at each deploy, and the containers are made from
neod's copy of what was judged, also at a later `up`: a change to the file takes effect only with a new deploy, which asks again.
A link may not lead it out of the stack's folder ([stack-files.md](stack-files.md)).

What a `build` section names on this server (build folders, additional contexts, Dockerfiles, SSH keys, caches) is judged as
mounts are. What passes, with or without a question, is also what Compose may open for that stack's builds
([stack-files.md](stack-files.md#what-compose-can-open)). A build input that is a link in the stack's folder to a place below
`/srv`, `/mnt` or `/media` asks, and what you allow is followed once, at the deploy.

An allowance belongs to one stack. It is asked for again when:

- it is another service, folder, device or capability;
- a mount that was read only can now write, or a closed network is now open;
- a driver option, a logging option or a similar value changed;
- a variable changed what a setting points at;
- you took the setting out, deployed, and put it back.

A rollback may also do what the revision it goes back to was allowed. That also holds when the deploy of that revision failed
or was stopped after you had approved it: going back to it does not ask again.

## When neod waits for you

- A deploy from git, from a webhook or from an image update waits on the stack's page.
- A rollback that needs more than is allowed waits too. While it waits, the files in the stack's folder have the content they had
  before: the files of the old revision are restored for the run that you approve. If the folder could not be put back, the
  approval says so. The details are in [stack-files.md](stack-files.md).
- The first deploy of a new stack from git or from a folder waits.
- If the files change while an approval is open, approving it shows you the new state first. Nothing is deployed from the old one.

## After an update of neod

Allowances recorded by an earlier version count for what the deployed revision really has, so an unchanged stack is not asked
again. Two settings were not recorded well enough and are asked for once more: a seccomp profile read from a file, and a device
given by a link inside the stack's folder or a projects folder.

Values of secret variables are not kept per revision. Where neod would have to know what a secret was back then (a stack on a
second server, or a rollback to a revision from before the update) and that secret decides the setting, it asks once.

An approval that was open during the update is shown again. If it held a password, approving it the first time only brings up
the new dialog: tick there.

## Passwords

A compose file can hold passwords in places no one looks: the options of a network share, the address of a log server, a driver
option. The approval dialog, the job log and the Assistant name such a setting and show `[redacted]` in place of the value. neod
still notices a change: it keeps a keyed hash of the value, made with a key that never leaves this server. The stack's own
compose file, in the editor, shows what you wrote.

The same key makes the hashes for a stack on a second server, because this server is the one that decides. After a restore onto a
server with another key, or if the key is lost, the old hashes match nothing and neod asks for those settings once more. Without
a key (`neo secrets init` was never run) a setting that needs a hash cannot be deployed.
