import type { RemoteProcess, Tunnel } from "@neo/host";
import { NeoError } from "@neo/shared";
import { type ApprovalConnection, INBOX_LIMITS } from "./approval/inbox.js";
import { APPROVAL_SOCKET_LIMITS } from "./approval/listener.js";
import { EVENT_SOCKET_LIMITS } from "./events-socket.js";
import { HOME_OF, HOME_USABLE } from "./remote-paths.js";
import type { Timers } from "./service.js";

// The way of the hooks from a saved ssh server: no forward (neod's key there forbids it) but a small listener on the server,
// started over a plain ssh of the server's own sign-in. It owns the two sockets of the hooks there and speaks with neod on its
// standard output and input. An event line is passed on and answered `ok` only after neod said so, otherwise the hook spools.
// A request of the decision hook is passed on and its connection held until neod says what to write on it; a hook that gets
// nothing shows Claude Code's own dialog. Everything it sends is untrusted text of a computer neod does not manage.
//
// neod -> listener: `.` (still here), `a <n> ok|no` (an event), `v <n> <line>` (the verdict for the request `n`), `c <n>`
// (close that request without a word). listener -> neod: `ready`, `busy` (somebody else listens on the socket), `no-socket`,
// `e <n> <line>` (an event), `q <n> <line>` (a request), `x <n>` (that request's hook is gone). `n` counts up and is never
// used twice by one listener.

/**
 * Perl of `perl-base` only, like the hooks. `@ARGV`: the events socket, its connections at once, bytes of a line, seconds a
 * connection may take, seconds without a word from neod after which it ends (a connection that died without saying so); the
 * approve socket, its connections at once, bytes of a request, seconds to send it, seconds it is held after that.
 */
const LISTENER_PERL = String.raw`
use strict;
use warnings;
use IO::Socket::UNIX;
use IO::Select;
use POSIX qw(EAGAIN EINTR);
my ($path, $max, $bytes, $secs, $idle, $apath, $amax, $abytes, $first, $hold) = @ARGV;
my (@made, %conn, %waiting, %asking);
my %open = (e => 0, q => 0);
sub leave {
	for (@made) { unlink $_->[0] if ((stat $_->[0])[1] || 0) == $_->[1] }
	exit 0;
}
$SIG{PIPE} = "IGNORE";
$SIG{$_} = \&leave for qw(HUP INT TERM ALRM);
sub again { $! == EAGAIN || $! == EINTR }
sub writable {
	my ($fh) = @_;
	my $w = "";
	vec($w, fileno($fh), 1) = 1;
	select(undef, $w, undef, 1);
}
sub tell_neod {
	my ($text) = @_;
	alarm 30;
	my $at = 0;
	while ($at < length $text) {
		my $n = syswrite(STDOUT, $text, length($text) - $at, $at);
		if (defined $n) { $at += $n }
		elsif (again()) { writable(\*STDOUT) }
		else { leave() }
	}
	alarm 0;
}
# a hook reads until the newline: a verdict that does not get there whole decides nothing
sub give {
	my ($sock, $text) = @_;
	my ($at, $until) = (0, time + 5);
	while ($at < length $text && time <= $until) {
		my $n = syswrite($sock, $text, length($text) - $at, $at);
		if (defined $n) { $at += $n }
		elsif (again()) { writable($sock) }
		else { return }
	}
}
sub listen_at {
	my ($p, $backlog) = @_;
	if (-S $p) {
		return "busy" if IO::Socket::UNIX->new(Type => SOCK_STREAM, Peer => $p, Timeout => 2);
		unlink $p;
	}
	return "no-socket" if -e $p;
	my $s = IO::Socket::UNIX->new(Type => SOCK_STREAM, Local => $p, Listen => $backlog) or return "no-socket";
	chmod 0600, $p;
	push @made, [$p, (stat $p)[1]];
	return $s;
}
my $events = listen_at($path, $max);
unless (ref $events) { tell_neod("$events\n"); exit 0 }
# without this one the events still come, and Claude asks in the terminal
my $asks = listen_at($apath, $amax);
$asks = undef unless ref $asks;
tell_neod("ready\n");
my $sel = IO::Select->new(\*STDIN, $events, $asks ? $asks : ());
my ($next, $in, $heard) = (0, "", time);
sub drop {
	my ($c) = @_;
	$sel->remove($c->{sock});
	delete $conn{$c->{key}};
	if ($c->{n}) { delete $waiting{$c->{n}}; delete $asking{$c->{n}} }
	$open{$c->{kind}}--;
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
			leave() unless sysread(STDIN, $in, 16384, length $in);
			$heard = $now;
			while ($in =~ s/^([^\n]*)\n//) {
				my $word = $1;
				if ($word =~ /^a (\d+) (ok|no)$/) {
					my ($c, $answer) = ($waiting{$1}, $2);
					next unless $c;
					syswrite($c->{sock}, "$answer\n");
					drop($c);
				} elsif ($word =~ /^v (\d+) (.+)$/) {
					my ($c, $line) = ($asking{$1}, $2);
					next unless $c;
					give($c->{sock}, "$line\n");
					drop($c);
				} elsif ($word =~ /^c (\d+)$/) {
					drop($asking{$1}) if $asking{$1};
				}
			}
			leave() if length($in) > 16384;
		} elsif ($no == fileno($events) || ($asks && $no == fileno($asks))) {
			my $kind = $no == fileno($events) ? "e" : "q";
			my $s = $fh->accept or next;
			if ($open{$kind} >= ($kind eq "e" ? $max : $amax)) { close $s; next }
			$s->blocking(0);
			my $key = fileno $s;
			my $until = $now + ($kind eq "e" ? $secs : $first);
			$conn{$key} = { sock => $s, key => $key, kind => $kind, buf => "", n => 0, until => $until };
			$open{$kind}++;
			$sel->add($s);
		} else {
			my $c = $conn{$no} or next;
			if ($c->{n}) {
				# a request that waits: what else its hook sends is nothing, but its end closes the card
				my $n = sysread($fh, my $more, 4096);
				next if $n || (!defined $n && again());
				tell_neod("x $c->{n}\n");
				drop($c);
				next;
			}
			my $had = length $c->{buf};
			my $n = sysread($fh, $c->{buf}, 65536, $had);
			unless ($n) { drop($c); next }
			my $end = index($c->{buf}, "\n", $had);
			my $cap = $c->{kind} eq "e" ? $bytes : $abytes;
			if ($end > $cap || ($end < 0 && length($c->{buf}) > $cap)) { drop($c); next }
			next if $end < 0;
			# one line per connection
			my $line = substr($c->{buf}, 0, $end);
			$c->{buf} = "";
			$c->{n} = ++$next;
			if ($c->{kind} eq "e") {
				$sel->remove($fh);
				$waiting{$next} = $c;
				tell_neod("e $next $line\n");
			} else {
				$c->{until} = $now + $hold;
				$asking{$next} = $c;
				tell_neod("q $next $line\n");
			}
		}
	}
	for my $c (values %conn) {
		next unless $now > $c->{until};
		tell_neod("x $c->{n}\n") if $c->{kind} eq "q" && $c->{n};
		drop($c);
	}
}
`;

/**
 * `$1` to `$8` as `LISTENER_PERL` takes them between and after the two paths. The state folder is made as the hooks make it
 * (under the passwd entry's home, 0700); a home that is missing or not the user's gets nothing. `exec`: no shell stays around it.
 */
export const LISTENER_SCRIPT = `# neo-server:listen
${HOME_OF}
${HOME_USABLE} || exit 0
umask 077
s="$h/.local/state/neo/claude"
mkdir -p -- "$s" && chmod 700 "$h/.local/state/neo" "$s" || exit 0
exec perl -e '${LISTENER_PERL}' -- "$s/events.sock" "$1" "$2" "$3" "$4" "$s/approve.sock" "$5" "$6" "$7" "$8"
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
	/** And one that sends more than this in one second (a request of the hook has at most 256 KiB). */
	bytesPerSecond: 8 * 1024 * 1024,
	/**
	 * One that sends and does not read what neod answers is cut off when this much waits for it: what neod writes is kept
	 * in memory until it is taken (a verdict has at most 8000 bytes).
	 */
	waitingBytes: 1024 * 1024,
	/** A connection on the approve socket has this long to send its request. */
	firstLineMs: APPROVAL_SOCKET_LIMITS.firstLineMs as number,
	/** And is held no longer than this after it: a little more than the longest neod keeps a card. */
	holdMs: (INBOX_LIMITS.waitCapSeconds + 30) * 1000,
};

export type ListenerLimits = typeof LISTENER_LIMITS;

/** The words after `neo-script`: the same limits neod's own events socket and approve socket have. */
export const listenerArgs = (limits: ListenerLimits = LISTENER_LIMITS) =>
	[
		EVENT_SOCKET_LIMITS.connections,
		EVENT_SOCKET_LIMITS.lineBytes,
		EVENT_SOCKET_LIMITS.connectionMs / 1000,
		limits.idleSeconds,
		APPROVAL_SOCKET_LIMITS.connections,
		APPROVAL_SOCKET_LIMITS.lineBytes,
		limits.firstLineMs / 1000,
		limits.holdMs / 1000,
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

/** A line of the listener is a hook's line behind `e <n> ` or `q <n> `. Only a request may be long. */
const LINE_MAX = EVENT_SOCKET_LIMITS.lineBytes + 32;
const REQUEST_LINE_MAX = APPROVAL_SOCKET_LIMITS.lineBytes + 32;

/**
 * One hook that waits on the server, as the approvals know it: its verdict goes to the input of the listener that passed the
 * request on, under that request's number, and to nothing else. After the close nothing more is written for it.
 */
class HookConnection implements ApprovalConnection {
	readonly #n: number;
	readonly #say: (text: string) => boolean;
	readonly #forget: () => void;
	readonly #closed: Array<() => void> = [];
	#open = true;

	constructor(n: number, say: (text: string) => boolean, forget: () => void) {
		this.#n = n;
		this.#say = say;
		this.#forget = forget;
	}

	reply(line: string): boolean {
		// exactly one line: what follows a newline would be a word of its own to the listener
		if (
			!this.#open ||
			line.length < 2 ||
			line.indexOf("\n") !== line.length - 1
		)
			return false;
		return this.#say(`v ${this.#n} ${line}`);
	}

	close(): void {
		if (!this.#open) return;
		this.#say(`c ${this.#n}\n`);
		this.gone();
	}

	/** The hook is gone, or the listener is: the card closes and nothing is written any more. */
	gone(): void {
		if (!this.#open) return;
		this.#open = false;
		this.#forget();
		for (const cb of this.#closed.splice(0)) {
			try {
				cb();
			} catch {
				// a callback that throws does not stop the others
			}
		}
	}

	onClose(cb: () => void): void {
		if (this.#open) this.#closed.push(cb);
		else queueMicrotask(cb);
	}
}

/**
 * neod's end of a started listener, as the hub's link: resolves once the listener says `ready`; rejects with why it does not
 * listen (ssh's failure in neod's words, `busy`, or that it did not start). Nothing the server wrote is put into an error.
 */
export function followListener(
	child: ListenerProcess,
	options: {
		onLine: (line: string) => boolean;
		/** A request of the decision hook. Without it every request is released at once. */
		onRequest?: (line: string, connection: ApprovalConnection) => void;
		limits?: Partial<ListenerLimits>;
		timers?: Timers;
		now?: () => number;
	},
): Promise<Tunnel> {
	const limits = { ...LISTENER_LIMITS, ...options.limits };
	const timers = options.timers ?? realTimers;
	const now = options.now ?? Date.now;
	const exits: Array<(code: number | null, stderr: string) => void> = [];
	const asks = new Map<number, HookConnection>();
	let lastAsked = 0;
	let exited: { code: number | null } | undefined;
	let ready = false;
	let closed = false;
	let parts: Buffer[] = [];
	let size = 0;
	let beat: unknown;
	let window = { at: now(), lines: 0, bytes: 0 };

	const close = () => {
		closed = true;
		if (beat !== undefined) timers.clearTimeout(beat);
		beat = undefined;
		parts = [];
		size = 0;
		// before the kill: what waited on this connection is answered by nobody
		for (const ask of [...asks.values()]) ask.gone();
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
	const say = (text: string): boolean => {
		if (closed || child.stdin.writableEnded || child.stdin.destroyed)
			return false;
		if (child.stdin.writableLength > limits.waitingBytes) {
			close();
			return false;
		}
		child.stdin.write(text);
		return true;
	};
	const heartbeat = () => {
		beat = timers.setTimeout(() => {
			say(".\n");
			heartbeat();
		}, limits.beatMs);
	};
	const request = (n: number, text: string) => {
		// a number counts once: a verdict must never find a second request under it
		if (n <= lastAsked) return;
		lastAsked = n;
		if (!options.onRequest || asks.size >= APPROVAL_SOCKET_LIMITS.connections) {
			say(`c ${n}\n`);
			return;
		}
		const connection = new HookConnection(n, say, () => asks.delete(n));
		asks.set(n, connection);
		try {
			options.onRequest(text, connection);
		} catch {
			connection.close();
		}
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
			const event = /^e (\d{1,10}) (.*)$/s.exec(line);
			if (event) {
				const [, n = "", text = ""] = event;
				let taken = false;
				try {
					taken = options.onLine(text);
				} catch {
					// not taken: the hook spools it
				}
				say(`a ${n} ${taken ? "ok" : "no"}\n`);
				return;
			}
			const asked = /^q (\d{1,10}) (.*)$/s.exec(line);
			if (asked) return request(Number(asked[1]), asked[2] ?? "");
			const gone = /^x (\d{1,10})$/.exec(line);
			if (gone) asks.get(Number(gone[1]))?.gone();
		};

		/** Whether the line that is coming in is longer than a line of its kind may be. */
		const tooLong = () =>
			size > LINE_MAX &&
			(size > REQUEST_LINE_MAX ||
				Buffer.concat(parts, 2).toString("latin1") !== "q ");

		child.stdout.on("data", (chunk: Buffer | string) => {
			let data = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
			while (!closed && data.length > 0) {
				const end = data.indexOf(10);
				const piece = end < 0 ? data : data.subarray(0, end);
				parts.push(piece);
				size += piece.length;
				// a line that no listener of neod's sends: the server is not listened to any further
				if (tooLong()) return close();
				if (end < 0) return;
				data = data.subarray(end + 1);
				const line = Buffer.concat(parts, size);
				parts = [];
				size = 0;
				const at = now();
				if (at - window.at >= 1000) window = { at, lines: 0, bytes: 0 };
				window.lines += 1;
				window.bytes += line.length;
				if (
					window.lines > limits.linesPerSecond ||
					window.bytes > limits.bytesPerSecond
				)
					return close();
				take(line.toString("utf8"));
			}
		});

		void child.exited.then((exit) => {
			exited = { code: exit.code };
			close();
			fail("The listener did not start", exit.failure);
			for (const cb of exits.splice(0)) cb(exit.code, "");
		});
	});
}
