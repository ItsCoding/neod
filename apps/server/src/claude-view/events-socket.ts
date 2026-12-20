import { chmod, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { SOCKET_PATH } from "@neo/host";
import { parseSpoolLine, type SpoolEvent } from "./plugin/spool.js";
import { HOME_OF, HOME_USABLE, PERL_PROBE } from "./remote-paths.js";

// neo's side of the hook events: a private unix socket that the hook's one-line connections reach (through an ssh
// remote forward, see events.ts), and the three fixed scripts that run on the machine's side of that link. Everything that
// arrives here is untrusted text from the machine's login user.

export const EVENT_SOCKET_LIMITS = {
	connections: 32,
	lineBytes: 8192,
	connectionMs: 2_000,
} as const;

export interface EventSocket {
	readonly path: string;
	close(): Promise<void>;
}

/**
 * Listens on `path` (an old file replaced, mode 0600). Every connection gives at most one line; longer or slower ones are cut.
 * A line that was taken is answered with `ok\n`: the machine's hook counts the socket as delivered only then (sshd accepts the
 * connection before it knows whether neo's end listens), and spools the line otherwise. A handler that returns `false` (or
 * throws) did not take the line: the answer is `no\n` and the hook spools it, so it is not lost.
 */
export async function listenEvents(
	path: string,
	onLine: (line: string) => unknown,
): Promise<EventSocket> {
	await rm(path, { force: true });
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		let buffer = Buffer.alloc(0);
		let done = false;
		const timer = setTimeout(
			() => socket.destroy(),
			EVENT_SOCKET_LIMITS.connectionMs,
		);
		timer.unref();
		const finish = (line: Buffer | null) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			if (line === null) {
				socket.destroy();
				return;
			}
			let taken = true;
			try {
				taken = onLine(line.toString("utf8")) !== false;
			} catch {
				// a handler that throws did not take the line, and does not stop the socket
				taken = false;
			}
			// say so, then close (the client waits for this line)
			socket.end(taken ? "ok\n" : "no\n");
		};
		socket.on("error", () => finish(null));
		socket.on("close", () => {
			clearTimeout(timer);
			sockets.delete(socket);
		});
		socket.on("data", (chunk: Buffer) => {
			if (done) return;
			// bytes are counted before anything is decoded
			buffer = Buffer.concat([buffer, chunk]);
			const newline = buffer.indexOf(10);
			if (newline >= 0)
				finish(
					newline <= EVENT_SOCKET_LIMITS.lineBytes
						? buffer.subarray(0, newline)
						: null,
				);
			else if (buffer.length > EVENT_SOCKET_LIMITS.lineBytes) finish(null);
		});
		socket.on("end", () => {
			// a client that closes without the final newline
			if (!done && buffer.length > 0) finish(buffer);
			else finish(null);
		});
	});
	server.maxConnections = EVENT_SOCKET_LIMITS.connections;
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(path, () => resolve());
	});
	await chmod(path, 0o600);
	return {
		path,
		async close() {
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await rm(path, { force: true });
		},
	};
}

export type LinkLine =
	{ kind: "event"; event: SpoolEvent } | { kind: "ping"; nonce: string };

/**
 * A hook event if the line is one; else a ping, which is `{"v":1,"ping":"<16 of [a-z0-9]>"}` with exactly these two keys
 * (an event whose field holds the word "ping" is still an event).
 */
export function parseLinkLine(line: string): LinkLine | null {
	if (line.length > EVENT_SOCKET_LIMITS.lineBytes) return null;
	const event = parseSpoolLine(line);
	if (event) return { kind: "event", event };
	if (!line.includes('"ping"')) return null;
	try {
		const raw = JSON.parse(line) as Record<string, unknown>;
		if (
			Object.keys(raw).length === 2 &&
			raw.v === 1 &&
			typeof raw.ping === "string" &&
			/^[a-z0-9]{16}$/.test(raw.ping)
		)
			return { kind: "ping", nonce: raw.ping };
	} catch {
		return null;
	}
	return null;
}

/**
 * Makes the state folder, removes a socket a killed forward left behind (a socket only, never a file), says the home folder.
 * Says nothing (and makes nothing) when that folder is missing, not a folder or not the user's (the status says why).
 */
export const PREP_SCRIPT = `${HOME_OF}
${HOME_USABLE} || exit 0
s="$h/.local/state/neo/claude"
mkdir -p -- "$s" && chmod 700 -- "$h/.local/state/neo" "$s" 2>/dev/null
[ -S "$s/events.sock" ] && rm -f -- "$s/events.sock"
[ -S "$s/bridge.sock" ] && rm -f -- "$s/bridge.sock"
[ -S "$s/approve.sock" ] && rm -f -- "$s/approve.sock"
printf 'home %s\\n' "$h"
`;

/**
 * The same for the bridge forward alone, run before it is reopened while the events forward is still up: PREP_SCRIPT would also
 * remove the live `events.sock`. sshd's `StreamLocalBindUnlink` is off by default, so a stale `bridge.sock` makes the next
 * `-R` fail.
 */
export const PREP_BRIDGE_SCRIPT = `${HOME_OF}
${HOME_USABLE} || exit 0
s="$h/.local/state/neo/claude"
mkdir -p -- "$s" && chmod 700 -- "$h/.local/state/neo" "$s" 2>/dev/null
[ -S "$s/bridge.sock" ] && rm -f -- "$s/bridge.sock"
printf 'home %s\\n' "$h"
`;

/** The same for the approve forward alone (the decision hook's socket): the events and bridge forwards may be live. */
export const PREP_APPROVE_SCRIPT = `${HOME_OF}
${HOME_USABLE} || exit 0
s="$h/.local/state/neo/claude"
mkdir -p -- "$s" && chmod 700 -- "$h/.local/state/neo" "$s" 2>/dev/null
[ -S "$s/approve.sock" ] && rm -f -- "$s/approve.sock"
printf 'home %s\\n' "$h"
`;

export function parsePrep(stdout: string): { home: string } | null {
	for (const line of stdout.split("\n")) {
		if (!line.startsWith("home ")) continue;
		const home = line.slice(5);
		return SOCKET_PATH.test(home) ? { home } : null;
	}
	return null;
}

/**
 * `$1` is a nonce of 16 characters [a-z0-9]. The perl snippet is the one of the hook, character for character (connect timeout 1 s,
 * alarm 2 s, SIGPIPE ignored, `ok` expected back within 2 s): the ping travels exactly the way an event does, and a test holds
 * the two equal. Exit 2 bad nonce, 3 no socket, 4 no usable perl (none, or without a module the hook loads, so the card never
 * says "socket" for a hook that cannot deliver by it), 5 failed (no connection, or neo did not answer `ok`).
 */
export const CHECK_SCRIPT = String.raw`${HOME_OF}
case $1 in ''|*[!abcdefghijklmnopqrstuvwxyz0123456789]*) exit 2;; esac
case $1 in ????????????????) ;; *) exit 2;; esac
sock="$h/.local/state/neo/claude/events.sock"
[ -S "$sock" ] || exit 3
${PERL_PROBE} >/dev/null 2>&1 || exit 4
printf '{"v":1,"ping":"%s"}\n' "$1" | perl -e '
	use IO::Socket::UNIX;
	$SIG{PIPE} = "IGNORE"; $SIG{ALRM} = sub { exit 1 }; alarm 2;
	my $wait = $ARGV[1];
	my $s = IO::Socket::UNIX->new(Type => SOCK_STREAM, Peer => $ARGV[0], Timeout => $wait < 1 ? $wait / 2 : 1) or exit 1;
	my $l = <STDIN>; print $s $l or exit 1; $s->flush;
	my ($in, $r) = ("", "");
	vec($in, fileno($s), 1) = 1;
	for (1 .. 4) {
		my ($n, $left) = select(my $out = $in, undef, undef, $wait);
		exit 1 unless $n > 0;
		$wait = $left;
		last unless sysread($s, $r, 16, length $r);
		last if $r =~ /\n/;
	}
	exit 1 unless $r eq "ok\n";
	close($s) or exit 1;
' "$sock" 2 || exit 5
`;

/** Moves the spool aside and prints its newest 192 KiB (a first line `cut` says the next line is partial). At most once per line. */
export const SPOOL_SCRIPT = `${HOME_OF}
s="$h/.local/state/neo/claude"; f="$s/events.jsonl"; r="$s/events.reading.jsonl"
[ -f "$r" ] || { [ -f "$f" ] && mv -f -- "$f" "$r"; }
[ -f "$r" ] || exit 0
if [ "$(wc -c <"$r")" -gt 196608 ]; then echo cut; tail -c 196608 -- "$r"; else cat -- "$r"; fi
rm -f -- "$r"
`;

/** The lines of SPOOL_SCRIPT's output; after a `cut` line the first line is partial and is dropped too. */
export function spoolLines(stdout: string): string[] {
	const lines = stdout.split("\n");
	if (lines.at(-1) === "") lines.pop();
	if (lines[0] === "cut") return lines.slice(2);
	return lines;
}
