# API tokens and MCP access

neod serves MCP (the Model Context Protocol) at `/mcp`, so Claude Code on another computer can use the same tools as the
Assistant: list and deploy stacks, write stack files, build images, run machines and so on. Nothing is installed on that
computer. Access uses API tokens that you make in Settings; each token has a risk ceiling.


There are two kinds of token. An **MCP token** (the default, made here) is what this page describes. A **`drop-upload` token** is
made and listed in Drop > Settings, for the iPhone Shortcut (see `docs/drop.md`), and is not in the list here. It is always stored
with the Read ceiling and no shell, it can only `POST /api/drop/inbox` to add files, text and links to Drop, and `/mcp` refuses it
(just as the inbox refuses an MCP token). You revoke it in Drop > Settings. Everything below is about MCP tokens.

## Set up Claude Code

1. In neod, open Settings > Keys & tokens and, under API tokens, choose New token.
2. Give it a name (for example the name of your laptop), pick a ceiling and a lifetime (below), and choose Create token.
   neod asks for your password again if you signed in more than 12 hours ago.
3. neod shows the token and the command once. Copy the command and run it on the computer where Claude Code runs:

```sh
claude mcp add --transport http neo https://<the panel's name>/mcp --header "Authorization: Bearer <token>"
```

The panel's name is neod's own LAN or Tailscale name (the gateway's name for neod, for example `neo.lab.example.org`); the dialog
fills it in when the gateway is set up. Use that name, not the one the Cloudflare tunnel serves: `/mcp` is not served through
the tunnel. The token is shown only once: neod
keeps a fingerprint of it, not the token, and cannot show it again. If it is lost, revoke it and make a new one.

Then ask Claude Code what neod has (`/mcp` lists the server and its tools). Claude Code's own permission prompt approves single
calls; neod adds the ceiling below it, and never waits for approval in the panel.

`/mcp` is part of the Assistant: it exists only where the Assistant feature is on.

## Ceilings

A token may run a tool only up to its ceiling. The ceilings are in rising order, and each one includes the ones before it. The
class of a tool is shown in its description over MCP (for example "(risk: control)"). It is the class the Assistant uses, with
one difference: a tool that makes something run, start, stop, rebuild, remove or expose is Control for a token at least, although
the Assistant does it without asking in a chat (there is no chat to ask in). The rule is: Safe creates and edits only; anything
that deploys, starts or stops, removes, or exposes needs Control; anything that makes something reachable from the internet needs
Always. A call is judged on its real input, so a tool that is harmless for one input and not for another is judged each time.

| Ceiling | What the token may do |
|---|---|
| Read | Look only: lists, status, logs, files. Nothing changes. |
| Safe | Also create and edit: stack files, new stacks (not deployed, with no name or route), stack drafts, notes, snapshots, small settings, and a private name or web address that needs a neod sign-in (`auth: neo`). It cannot deploy, start, stop, remove or expose anything, or set a stack to deploy by itself. |
| Control | Also deploy (and roll back) stacks, start and stop stacks, containers and machines, create machines and change their hardware or disk, build and pull images, and revert snapshots; set a stack to deploy by polling or change its git branch or compose path; remove private names, web addresses and custom apps; serve a custom app through neod; and open a private name or web address that needs no neod sign-in, or a direct LAN port. A deployed container runs any code with network access, including its own tunnels to the internet. This is the default. |
| Always | Also delete, prune, move a machine to another box or one of its disks to another place, move the data of an app, make things public (a public hostname, an Access policy, a tunnel route, and a stack's webhook deploy, which opens the public `hooks` name), and restore a stack's files in a rollback: everything the Assistant can do. |

The tools that are Control for a token although the Assistant classes them Safe are:

- always Control: `stack_deploy`, `stack_rollback`, `stack_power`, `container_power`, `machine_power`, `machine_create`,
  `machine_hardware_set`, `machine_disk_expand`, `image_build`, `image_pull`, `image_use_build` and `custom_app_remove`;
- Control for some inputs: `stack_create` with `deploy: true`; `stack_update` that sets auto deploy to polling (any mode that is
  not manual or webhook), changes `branch` or `composePath`, or sets a variable (plain or secret) on a
  stack that deploys by itself (a git stack on polling or a webhook, or one with an enabled auto-update item: the variable goes
  live at its next automatic deploy; neod reads the stack's stored settings for each call, and a stack it cannot read counts as
  one that does); `custom_app_add` with a `route`;
  `custom_app_edit` that sets or removes a `route` or changes the address (`url`); and `publishing_set` with the actions
  `stack_internal_remove`, `machine_web_address_remove`, `stack_internal_update`, `stack_direct` (either way), and
  `stack_internal_add` or `machine_web_address_set` unless the call says `auth: neo`.

Always for a token: `stack_update` with `autoDeploy.mode: webhook` (it creates the public `hooks` name over Cloudflare);
`stack_create` with an `internal` name and `stack_update` that adds one (these tools give the new name access `any`, with no neod
sign-in, which is not private: `publishing_set` with access `any` is Always for the same reason); and, as for
the Assistant, every delete and prune, the public (Cloudflare) `publishing_set` actions, switching a stack's LAN access on, a
rollback that restores files, and writes to live data. The list can only raise a class, never lower one.

Every Control call (and every shell call) goes through the terminal's rules before it runs: a connection that is not HTTPS, Tailscale
or local is refused, and you need a password sign-in to the panel within the last 12 hours (see below).

Calls above the ceiling are refused with a message that says which ceiling the call needs, and they are in the call log.

### The shell switch

Running commands is not part of any ceiling. It is a separate switch, "Allow shell", off by default, and it needs the Control
or Always ceiling (neod refuses the switch for Read and Safe). With it, the token may use:

- the host shell (`host_shell`), where the host has one;
- commands, file writes and file reads inside a machine (`machine_exec`, `machine_file_write`, `machine_file_read`). For a token
  these count as shell, not as Control, because they run as root in the guest, and a file in a guest can be a private key.

Without the switch these tools are not listed and a call is refused ("This token may not use the shell.").

### Tools that are never offered

The chat-only tools are not offered over MCP: the Assistant's memory (`memory_remember`, `memory_forget`), the web gate
(`web_access`), the computer toolset (`computer`, `machine_use`, and anything that returns screenshots), and using an
app you allowed for one conversation (`app_list`, `app_request`; see `docs/app-login.md`). Web access is
never allowed for a token. A tool whose class neod cannot tell is refused.

## The 12-hour rule

Some calls need a recent password sign-in, as the Terminal does: every Control call (deploy, start and stop, machines, image
builds, snapshot revert), the Files tools (`files_*`, like the Files app), the host shell and machine commands and files, and
any call whose router asks for a recent login. These succeed only if you signed in to the panel with
your password, in any browser session, within the last 12 hours. Otherwise the call is refused at once with:

> Sign in to neod with your password, then retry.

A token call never waits for a sign-in. Sign in to neod in the browser, then run the call again. In short:

- Control calls need a password sign-in to the panel within the last 12 hours (and an HTTPS, Tailscale or local connection).
- The Files tools (`files_*`) need a password sign-in to the panel within the last 12 hours.
- Shell (the host shell, and commands, file writes and file reads inside machines) needs the shell switch, and the same recent sign-in.

Making and revoking tokens needs the same recent sign-in, and a token can never make or revoke tokens: that is only possible in
the panel.

## Limits

- One call runs at most 10 minutes; a closed connection ends it.
- A request is at most 1 MB. Text files can be written with `files_write` and `files_edit`; there are no binary or bulk
  uploads.
- Five wrong tokens from one address in 15 minutes block that address for a while (HTTP 429).

## Lifetime and expiry

A token lives 30 days, 90 days (the default), 1 year, or has no expiry; you choose when you make it. Home shows a notice from 7
days before a token expires and another while it is expired. Revoking the token clears the notice.

## Where calls are logged

- Settings > Keys & tokens > API tokens > View calls: every call of a token, newest first (time, tool, a short summary, the outcome Ran, Refused
  or Failed, the reason, and the address it came from). Refused calls are included. The newest 1000 calls of each token are kept.
  The summary names the target (a stack, a machine, a path), never the input itself.
- The audit log: one row per call, with the actor `token:<name>` and the token id in the detail. Making and revoking tokens is
  audited as you; the token itself is never logged, stored or audited.
- Jobs that a call starts show up in the Jobs list as today.

## Revoking

In Settings > Keys & tokens, under API tokens, choose the menu of the token, then Revoke. It takes effect on the next call: that call is answered
with HTTP 401. A revoked or expired token stays in the list, with its calls, so you can see what it did.

**A restore of neod ends every API token**, the upload tokens of Drop included. Afterwards connect Claude Code again with a new
token (step 1 above), and put a new upload token into the iPhone Shortcut (`docs/drop.md`).

## Reach

`/mcp` is served on the panel's own name, on the LAN and over Tailscale. It is never served through the Cloudflare tunnel: a
request that comes through the tunnel gets 404, and so does one that did not come through the panel's internal listener (the
gateway's Caddy, on the same computer). A request straight to neod's own address, which does not come from Caddy, is a 404 too.

## Troubleshooting

| Claude Code shows | Cause |
|---|---|
| 401 | The token is wrong, expired or revoked. Make a new one. |
| 404 | `/mcp` was reached through the tunnel or a non-panel name, or the Assistant feature is off. |
| 429 | Too many wrong tokens from this address. Wait 15 minutes. |
| "This token's ceiling is …; … needs …" | The call is above the token's ceiling. Make a token with a higher ceiling. |
| "This token may not use the shell." | The tool needs the shell switch. |
| "Sign in to neod with your password, then retry." | The 12-hour rule. Sign in in the browser, then retry. |
