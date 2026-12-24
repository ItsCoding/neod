# Sign in to apps with neod

Feature `app-login`. An app's internal address can ask for neod's sign-in (`login`): neod's gateway checks every request
before the app sees it. The sign-in itself has an address of its own, `login.<your zone>`, and no new app address can take
that name while the feature is on.

## What a visitor goes through

The first visit of a browser to such an app goes to `login.<zone>`, from there to the panel (which checks that the owner is
signed in there, on this network) and back to the app. No password is typed into anything but the panel. The sign-in at an
app ends with the sign-in of the panel it came from, when the network changes, or when the app's address or its rules say so.

## What the app is told

With "Tell the app" on, the request that reaches the app carries:

| Header | Value |
| --- | --- |
| `Remote-User` | the person's short name |
| `Remote-Email` | the e-mail address, when there is one |
| `Remote-Name` | the display name |
| `Remote-Groups` | `owner` |

Header values are printable ASCII. In a name, control characters are dropped, and every byte of UTF-8 outside space to `~`,
and `%` itself, is written as `%XX`: percent-decoding gives the name back.

What a visitor sends under these names himself is removed by the gateway, in every spelling. An app must still be reachable
through the gateway only: whoever reaches its port directly can send any header.

## What passes without a sign-in

- **Home network without sign-in**: visitors on the home network reach the app, and nobody is named. It has no effect while
  "Tell the app" is on.
- **Open paths**: exact paths, or everything under a path ending in `/*`. Only a path written plainly counts: with `%`
  escapes, `.` or `..` parts or doubled slashes it is not the open path.

Both are decided by neod for each request, so they need neod running, like every other request to the app.

## Limits

- A connection that is already open (a websocket, a long download) is not cut when the sign-in ends. It ends when the app or
  the gateway closes it.
- Apps on neighbouring names can set cookies for the whole zone. The panel and the sign-in address take up to 64 KiB of
  request headers; past that they answer with a page that removes neod's own cookies.
