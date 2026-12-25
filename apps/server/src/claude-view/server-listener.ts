import type { RemoteProcess, Tunnel } from "@neo/host";
import { NeoError } from "@neo/shared";
import { EVENT_SOCKET_LIMITS } from "./events-socket.js";
import { HOME_OF, HOME_USABLE } from "./remote-paths.js";
import type { Timers } from "./service.js";

// The way of the hook events from a saved ssh server: no forward (neod's key there forbids it) but a small listener on the
// server, started over a plain ssh of the server's own sign-in. It owns the hooks' socket there, passes each line to neod on
// its standard output and answers the hook `ok` only after neod said so on its standard input; otherwise the hook spools.
// Everything it sends is untrusted text of a computer neod does not manage.
//
// neod -> listener: `.` (still here), `a <n> ok|no`. listener -> neod: `ready`, `busy` (somebody else listens on the socket),
// `no-socket`, `e <n> <line>`.

/**
 * Perl of `perl-base` only, like the hooks. `@ARGV`: socket path, connections at once, bytes of a line, seconds a connection
 * may take, seconds without a word from neod after which it ends (a connection that died without saying so).
 */
const LISTENER_PERL = String.raw`
use strict;
use warnings;
use IO::Socket::UNIX;
use IO::Select;
my ($path, $max, $bytes, $secs, $idle) = @ARGV;
my ($ino, %conn, %waiting);
sub leave { unlink $path if defined $ino && ((stat $path)[1] || 0) == $ino; exit 0 }
$SIG{PIPE} = "IGNORE";
$SIG{$_} = \&leave for qw(HUP INT TERM ALRM);
sub tell_neod {
	my ($text) = @_;
	alarm 30;
	my $at = 0;
	while ($at < length $text) {
		my $n = syswrite(STDOUT, $text, length($text) - $at, $at);
		leave() unless $n;
		$at += $n;
	}
	alarm 0;
}
if (-S $path) {
	if (IO::Socket::UNIX->new(Type => SOCK_STREAM, Peer => $path, Timeout => 2)) { tell_neod("busy\n"); exit 0 }
	unlink $path;
}
my $listen = -e $path ? undef : IO::Socket::UNIX->new(Type => SOCK_STREAM, Local => $path, Listen => $max);
unless ($listen) { tell_neod("no-socket\n"); exit 0 }
chmod 0600, $path;
$ino = (stat $path)[1];
tell_neod("ready\n");
my $sel = IO::Select->new(\*STDIN, $listen);
my ($next, $in, $heard) = (0, "", time);
sub drop {
	my ($c) = @_;
	$sel->remove($c->{sock});
	delete $conn{$c->{key}};
	delete $waiting{$c->{n}} if $c->{n};
	close $c->{sock};
}
while (1) {
	my @ready = $sel->can_read(1);
	my $now = time;
	leave() if $now - $heard > $idle;
	for my $fh (@ready) {
		my $no = fileno($fh);
		next unless defined $no;
		if ($no == fileno(STDIN)) {
			leave() unless sysread(STDIN, $in, 4096, length $in);
			$heard = $now;
			while ($in =~ s/^([^\n]*)\n//) {
				my $word = $1;
				next unless $word =~ /^a (\d+) (ok|no)$/;
				my ($c, $answer) = ($waiting{$1}, $2);
				next unless $c;
				syswrite($c->{sock}, "$answer\n");
				drop($c);
			}
			leave() if length($in) > 4096;
		} elsif ($no == fileno($listen)) {
			my $s = $listen->accept or next;
			if (keys %conn >= $max) { close $s; next }
			$s->blocking(0);
			my $key = fileno $s;
			$conn{$key} = { sock => $s, key => $key, buf => "", n => 0, until => $now + $secs };
			$sel->add($s);
		} else {
			my $c = $conn{$no} or next;
			my $n = sysread($fh, $c->{buf}, 4096, length $c->{buf});
			unless ($n) { drop($c); next }
			my $end = index($c->{buf}, "\n");
			if ($end > $bytes || ($end < 0 && length($c->{buf}) > $bytes)) { drop($c); next }
			next if $end < 0;
			# one line per connection: it now only waits for the answer
			$sel->remove($fh);
			$c->{n} = ++$next;
			$waiting{$next} = $c;
			tell_neod("e $next " . substr($c->{buf}, 0, $end) . "\n");
		}
	}
	for my $c (values %conn) { drop($c) if $now > $c->{until} }
}
`;

/**
 * `$1` to `$4` as `LISTENER_PERL` takes them after the path. The state folder is made as the hooks make it (under the passwd
 * entry's home, 0700); a home that is missing or not the user's gets nothing. `exec`: no shell stays around it.
 */
export const LISTENER_SCRIPT = `# neo-server:listen
${HOME_OF}
${HOME_USABLE} || exit 0
umask 077
s="$h/.local/state/neo/claude"
mkdir -p -- "$s" && chmod 700 "$h/.local/state/neo" "$s" || exit 0
exec perl -e '${LISTENER_PERL}' -- "$s/events.sock" "$1" "$2" "$3" "$4"
`;

export const LISTENER_LIMITS = {
	/** The listener ends itself when neod says nothing for this long. */
	idleSeconds: 90,
	/** How often neod says that it is there. */
	beatMs: 20_000,
	/** From the start of the ssh (after a saved password's login) to `ready`. */
	readyMs: 30_000,
	/** A server that sends more lines in one second than this is cut off (the hub takes far fewer). */
	linesPerSecond: 500,
};

export type ListenerLimits = typeof LISTENER_LIMITS;

/** The words after `neo-script`: the same limits neod's own events socket has. */
export const listenerArgs = (limits: ListenerLimits = LISTENER_LIMITS) =>
	[
		EVENT_SOCKET_LIMITS.connections,
		EVENT_SOCKET_LIMITS.lineBytes,
		EVENT_SOCKET_LIMITS.connectionMs / 1000,
		limits.idleSeconds,
	].map(String);

export type ListenerProcess = RemoteProcess & { signedIn?: Promise<void> };

const realTimers: Timers = {
	setTimeout(fn, ms) {
		const handle = globalThis.setTimeout(fn, ms);
		handle.unref?.();
		return handle;
	},
	clearTimeout(handle) {
		globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
	},
};

/** A line of the listener is a hook's line behind `e <n> `. */
const LINE_MAX = EVENT_SOCKET_LIMITS.lineBytes + 32;

/**
 * neod's end of a started listener, as the hub's link: resolves once the listener says `ready`; rejects with why it does not
 * listen (ssh's failure in neod's words, `busy`, or that it did not start). Nothing the server wrote is put into an error.
 */
export function followListener(
	child: ListenerProcess,
	options: {
		onLine: (line: string) => boolean;
		limits?: Partial<ListenerLimits>;
		timers?: Timers;
		now?: () => number;
	},
): Promise<Tunnel> {
	const limits = { ...LISTENER_LIMITS, ...options.limits };
	const timers = options.timers ?? realTimers;
	const now = options.now ?? Date.now;
	const exits: Array<(code: number | null, stderr: string) => void> = [];
	let exited: { code: number | null } | undefined;
	let ready = false;
	let buffer = "";
	let beat: unknown;
	let window = { at: now(), lines: 0 };

	const close = () => {
		if (beat !== undefined) timers.clearTimeout(beat);
		beat = undefined;
		buffer = "";
		if (!exited) child.kill();
	};
	const tunnel: Tunnel = {
		close,
		onExit(cb) {
			if (exited) cb(exited.code, "");
			else exits.push(cb);
		},
		stderr: () => "",
	};
	const say = (text: string) => {
		if (!child.stdin.writableEnded && !child.stdin.destroyed)
			child.stdin.write(text);
	};
	const heartbeat = () => {
		beat = timers.setTimeout(() => {
			say(".\n");
			heartbeat();
		}, limits.beatMs);
	};

	return new Promise<Tunnel>((resolve, reject) => {
		let over = false;
		let patience: unknown;
		const fail = (message: string, cause?: Error) => {
			if (over) return;
			over = true;
			if (patience !== undefined) timers.clearTimeout(patience);
			close();
			reject(cause ?? new NeoError("UNAVAILABLE", message));
		};
		const wait = () => {
			if (!over)
				patience = timers.setTimeout(
					() => fail("The server did not answer in time"),
					limits.readyMs,
				);
		};
		if (child.signedIn) void child.signedIn.then(wait);
		else wait();

		const take = (line: string) => {
			if (!ready) {
				if (line === "busy")
					return fail(
						"Another connection of neod already listens for this account on the server",
					);
				if (line !== "ready") return fail("The listener did not start");
				ready = true;
				over = true;
				if (patience !== undefined) timers.clearTimeout(patience);
				heartbeat();
				return resolve(tunnel);
			}
			const match = /^e (\d{1,10}) (.*)$/.exec(line);
			if (!match) return;
			const [, n = "", event = ""] = match;
			let taken = false;
			try {
				taken = options.onLine(event);
			} catch {
				// not taken: the hook spools it
			}
			say(`a ${n} ${taken ? "ok" : "no"}\n`);
		};

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			buffer += chunk;
			for (;;) {
				const end = buffer.indexOf("\n");
				if (end < 0 || end > LINE_MAX) break;
				const line = buffer.slice(0, end);
				buffer = buffer.slice(end + 1);
				const at = now();
				if (at - window.at >= 1000) window = { at, lines: 0 };
				window.lines += 1;
				if (window.lines > limits.linesPerSecond) return close();
				take(line);
			}
			// a line that no listener of neod's sends: the server is not listened to any further
			if (buffer.length > LINE_MAX) close();
		});

		void child.exited.then((exit) => {
			exited = { code: exit.code };
			close();
			fail("The listener did not start", exit.failure);
			for (const cb of exits.splice(0)) cb(exit.code, "");
		});
	});
}
