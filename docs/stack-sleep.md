# Sleep when idle (Docker stacks)

For web apps you visit now and then. The whole Compose stack is stopped (or paused) while nobody uses it, and the next
visit to one of its URLs starts it again. Everything in the stack sleeps, its workers and databases too: keep shared
databases, backup tools, schedulers and anything with background work in a stack that stays awake. VMs are not covered,
and neither are apps on a second box (`second-box.md`): they have no web address yet.

## Switching it on

1. Deploy the stack and publish a private URL, a Cloudflare URL, or both. A name added later needs one more deploy.
2. **Docker > your stack > Settings > Sleep when idle.** Choose the idle time (10 minutes, 30 minutes, 1 hour, 3 hours)
   and **Stop** (frees the memory; a wake takes as long as the app needs to start) or **Pause** (keeps the memory, wakes
   at once).
3. **Sleep now** and then visit a URL to try it.

It cannot be switched on for a stack that deploys itself from git (set auto-deploy to manual), for one with a draft
waiting to be deployed, or for an Apps dev stack (those have their own idle timer).

| Wake policy, per URL | While the stack is asleep |
| --- | --- |
| Wakes it (default) | Any request starts the app, API calls included. |
| Only a browser visit wakes it | A page load starts it; other requests get 503. |
| Visitors are asked to start it | A browser sees a **Start** button. |
| Never wakes it | The URL works only while the stack is awake. |

Access rules are checked before anything wakes: a client the URL refuses is refused asleep or awake. The policies are
not authentication. A public name without Cloudflare Access is woken by bots and scanners.

## What happens to a request

While the stack is awake, neod is not in the path: the gateway forwards to the app as before and only sends a line with
time, host and status to neod (a UDP datagram on the loopback address, so a neod that is stuck or restarting never holds
a request up; the port is 8097, `NEO_SLEEP_LOG_PORT` changes it). While it sleeps, the gateway asks neod before
forwarding. neod holds the question, wakes the stack and says "go on"; the gateway then sends the original request, body
included, to the app. neod never sees the body, cookies or credentials.

The gate of each opted-in URL is in the gateway's configuration all the time; it is switched on by an empty marker file
per URL in `/var/lib/neo-gateway/caddy/sleep` that neod creates before it stops the stack and removes once the app
answers. Caddy looks for the file on each request, so going to sleep and waking never reload the gateway. A change of
a stack's URLs or of its sleep setting does. If neod cannot write a marker, the stack is not put to sleep.

- A browser gets a waiting page after 8 seconds, which reloads the same address when the app answers. Other requests are
  held for up to 30 seconds, then get 503 with `Retry-After`.
- The app counts as started when its readiness path answers: on `/` anything but 502, 503 and 504; another path must
  answer 2xx or 3xx. The default timeout is 120 seconds.
- Public visitors see "the application" on these pages, never the stack's name, and no mention of neod; your LAN and
  Tailscale clients see the name.
- A flood on a sleeping URL is capped before it reaches the state machine: more than 100 requests a second for one stack
  get an immediate 503 with `Retry-After: 5`, and so do wakes beyond the 12 an hour.
- A failed wake leaves the stack asleep; the next request tries again. More than 12 automatic wakes in an hour are
  refused (503) and reported.

## What keeps it awake

Requests (not `robots.txt`, favicons, `/.well-known/*`, prefetches, the **Ignored paths** or a 403), open websockets,
streams and uploads, attached container terminals, running stack jobs, more than 64 KB of network traffic or more than
5 % of a core in the last five minutes, and **Keep awake for 1 hour**. When neod cannot measure one of these (a gateway
that does not log, a Docker that does not answer), the stack stays awake.

**Stop** by the owner is final: no request wakes the stack until it is started or deployed again.

## Limits

- Direct LAN ports and container-to-container calls do not pass the gateway: they neither wake the stack nor keep it
  awake, beyond the traffic they cause.
- Switching Sleep when idle on or off, and changing a stack's URLs, reload the gateway; long-running connections
  through it (to any app) are closed five minutes later and clients reconnect. Falling asleep and waking do not.
- The access log lines are unauthenticated datagrams on the loopback address: another program on the NUC can send
  lines that keep a stack awake (never one that puts it to sleep). The heartbeat that proves the log flows carries a
  random part for each ping, so a forged line cannot make a dead log look alive.
- If something else holds UDP port 8097 (a stack that publishes it, a container on the host network), neod takes a free
  loopback port and tells the gateway, and Sleep when idle works as before. A stack that publishes `8097/udp` while neod
  holds the port fails to deploy with Docker's "address already in use": publish another port, or set
  `NEO_SLEEP_LOG_PORT` for neod. If neod can bind no port at all, the stack card and Attention say so, stacks are not put
  to sleep, sleeping ones still wake, and neod tries again every 30 seconds.
- While neod is restarting or updating, sleeping stacks cannot be woken (502). Awake ones are not affected.
- A backup of a sleeping stack with database dumps starts its database services for the dumps and puts them back.
- **Before going back to an older neod release,** switch Sleep when idle off (or wake the stacks): a release without it
  does not know that a stack sleeps and leaves it stopped.
- The uninstaller wakes every sleeping stack before neod stops and prints a line per stack, then removes the marker
  folder. Start the ones it could not wake in Docker.

Sleep when idle is for Docker stacks only; virtual machines are not put to sleep this way.
