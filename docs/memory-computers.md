# Memory on your computers

With the feature `memory`, Claude Code on your own computers can send a project's conversations to your neod. Every computer
is connected the same way, over neod's private name, at home and through Tailscale. Private names have to be set up.

## What a computer needs

- macOS or Linux, with `curl`.
- Claude Code 2.1.326 or newer.
- neod's private name resolves there and its certificate is accepted. With neod's default (a public certificate) there is
  nothing to do. If neod uses its own certificate authority, add that authority to the computer's trust store first (Keychain
  on macOS, `update-ca-certificates` on Debian). No certificate check is ever switched off.

## Add a computer

In neod: Memory, Computers, **Add a computer**. Copy the command and run it in a terminal on that computer:

```sh
curl -fsS https://<neod's private name>/memory/connect/<code> | sh
```

The code is good once, for 10 minutes. The command adds neod's plugin list to Claude Code, installs the plugin `neo`, and gets
the computer its own access, which goes into Claude Code's plugin settings (the token in the Keychain on macOS, in
`~/.claude/.credentials.json` on Linux). It runs nothing as administrator and changes nothing else.

Machines neod manages (the host, VMs, boxes) do not need this: installing the Claude Code plugin from neod sets the address
and an access of the machine's own while Memory is on.

The plugin a computer gets from this command only holds the memory part: it has no hooks for events or approvals.

## What Claude Code gets from neod

In a project with a Yes (or Only facts), the plugin also gives Claude Code:

- at a session's start, up to 4,000 characters of what you said or wrote about the project,
- the tools `memory_search`, `memory_read`, `memory_remember` and `memory_project`,
- the command `/neo-remember <text>`, which keeps one thing for the project.

A computer sees what it sent itself. What other computers sent to the same project it sees only after you allowed it under
Computers ([Computers](memory.md#computers)).

## Newer versions

Claude Code does not update plugins of other sources by itself. Either switch updates on (`/plugin`, Marketplaces, `neo-os`),
or run:

```sh
claude plugin marketplace update neo-os && claude plugin update neo@neo-os
```

then start Claude Code again (or `/reload-plugins`).

## Remove it

On the computer, one command removes the plugin, the address and the token:

```sh
claude plugin marketplace remove neo-os
```

What stays there is the plugin's own small store (`~/.claude/plugins/store/neo_neo-os-*.json`: your answers per project, folder
paths, how far each transcript was sent; no conversation and no token). Delete it if you want that gone too.

In neod, **Remove access** on the computer ends its token at once. The plugin then says so, sends nothing, and names the two
ways on: a new command, or the removal above. Removing the plugin from a managed machine, or removing the VM or box in neod,
does the same for that machine. What a computer already sent stays in neod until you delete it.

## Who is called

Only your neod: the command, the plugin list and the plugin come from it, and the plugin sends to it. The command keeps Claude
Code's own optional traffic off for its calls (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`); what Claude Code does when you use
it is between you and Anthropic, as before.
