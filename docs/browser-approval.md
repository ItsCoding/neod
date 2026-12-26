# Approving a new browser

neod knows the browsers you have used before. A browser it does not know yet waits after the right password or passkey (and the
code, with two-factor on) until you let it in. The waiting page shows a code of six characters.

## Ways to approve

- **From a device you already use.** neod shows a popup there: on the desktop a card at the top right, on the phone a sheet (a
  bar while you are typing or in a terminal). It names the browser, its network and the address it asks from. Type the code of
  the new browser and confirm with your password or passkey. A device with push messages on is also told while neod is closed.
- **The power button** on the server. It approves nothing while more than one browser waits.
- **The command** on the server: `sudo neo device approve <code>`.

The popup is closed with the cross. It stays under "needs attention" until somebody answers or the time runs out.

## The settings

Settings, Network access, row "New browsers". Each network has its own, and it counts for the network the new browser is on.

| Choice | Your devices | Power button | Command |
|---|---|---|---|
| Devices, button or command | yes | yes | yes |
| Button or command | no | yes | yes |
| Devices or command | yes | no | yes |
| Command only | no | no | yes |
| Not allowed | no | no | no |

The home network starts with "Devices, button or command", Tailscale with "Command only", the internet with "Not allowed".

An update from a version without approval from devices switches it on for a home network set to "Button or command", and says so
once. A network set to "Command only" or "Not allowed" stays as it is.

## Where you can approve from

From an approved browser on your home network or over Tailscale, also where Settings is view only there. From the internet, and
from a network where Settings is hidden, you can only refuse. "That was not me" works everywhere you are signed in.

## Limits

- Up to three browsers wait at once, one per address. One address can start to wait five times a minute. Of IPv6, a /64
  counts as one address, so machines that share one, as at home, also share the place and the five.
- Three tries for the code of one browser, and ten wrong codes in an hour for all of them. After that the command still works.
- A browser waits five minutes where your devices can approve, two minutes otherwise.
- At most five push messages an hour. Later browsers still show inside neod.

## A code somebody tells you

**Type a code only when you can see the screen that shows it, and you opened that browser yourself.**

The code belongs to the browser that shows it. Whoever types it lets that browser in. Somebody who has your password can try to
get the last step from you: they call or write, say they are helping you, and read you a code to type. A page that looks like
neod can do the same. Nobody who helps you needs you to type their code.

## When it was not you

1. Press **That was not me**. The browser is refused at once, no password needed.
2. Change what it used, right there:
   - **Change password** (Settings, Sign-in security). This also ends every other session and every browser that still waits.
   - **Remove passkey**, when it signed in with a passkey.
3. Look at **Devices** on the same page. Remove every browser you do not know. A new password does not remove a browser that was
   approved before.
4. Look at **Browser approvals** there: who asked, from which address, and who answered.

Where Settings is view only or hidden, do this from your home network. Where the password is switched off (passkeys only), the
panel cannot change it: run `sudo neo reset-password --keep-devices` on the server.

## Push messages

A device gets the message about a waiting browser when push is on for it (Settings, Notifications). A device that had push on
before an update starts to get it once it has opened neod again. The message names the browser, the network and the time, never
the code. neod needs HTTPS for push messages.

Signing out does not stop it, as with neod's other messages: on a computer you share, remove the browser under Devices or turn
push off for it.
