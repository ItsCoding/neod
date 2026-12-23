# Approving risky stack settings

Some Compose settings amount to control of the whole server: host networking, privileged mode, devices, folders of the server,
the Docker socket. neod deploys a stack with such a setting only after you have allowed it, and only you can: the Assistant and
MCP clients cannot approve anything.

## What stays allowed

What you allowed for a stack stays allowed while it is unchanged. When a later change adds something, the dialog asks for a tick
on the new setting only and lists what is already allowed below it. The deploy then runs with both.

An allowance belongs to one stack. It is asked for again when:

- it is another service, folder, device or capability;
- a mount that was read only can now write, or a closed network is now open;
- a driver option, a logging option or a similar value changed;
- a variable changed what a setting points at;
- you took the setting out, deployed, and put it back.

A rollback may also do what the revision it goes back to was allowed.

## When neod waits for you

- A deploy from git, from a webhook or from an image update waits on the stack's page.
- A rollback that needs more than is allowed waits too. For a stack written in the panel on this server, the files in the stack's
  folder have been restored by then, and they stay so if you do not approve.
- The first deploy of a new stack from git or from a folder waits.
- If the files change while an approval is open, approving it shows you the new state first. Nothing is deployed from the old one.

## After an update of neod

Allowances recorded by an earlier version count for what the deployed revision really has, so an unchanged stack is not asked
again. Two settings were not recorded well enough and are asked for once more: a seccomp profile read from a file, and a device
given by a link inside the stack's folder or a projects folder.

Values of secret variables are not kept per revision. Where neod would have to know what a secret was back then (a stack on a
second server, or a rollback to a revision from before the update) and that secret decides the setting, it asks once.
