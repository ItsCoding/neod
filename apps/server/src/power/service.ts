import { type ChildProcess, spawn } from "node:child_process";
import { watchButton } from "./button.js";

/**
 * The life cycle of neo-power around `watchButton`: which process reads an input device, and how the service stops.
 *
 * Why a child process reads the device (`cat /dev/input/eventN`) and not `fs.createReadStream`: a read of an input device blocks until
 * the next key event, and Node does it in a libuv thread-pool thread. A read that is in progress cannot be cancelled (closing
 * the stream does not wake it), and `process.exit()` joins the thread pool before it ends the process, so a service that
 * exits on SIGTERM never did: systemd waited 90 s ("stop-sigterm timed out") and then sent SIGKILL, at every restart of neo,
 * every update and every shutdown (found on the NUC). A pipe from a child is read by the event loop (epoll), and the child can
 * simply be signalled, so stopping is prompt.
 */

const CAT = "/usr/bin/cat";

export interface DeviceReader {
	/** The raw bytes of the device (input_event records), or of whatever the reader process writes. Ends when it ends. */
	events: AsyncIterable<Buffer>;
	/** Stops reading: the reader process gets SIGTERM and `events` ends. Safe to call twice. */
	close(): void;
}

/** Reads `path` with a fixed argv, no shell. A reader that cannot start (or that exits) ends `events`; its stderr goes to the journal. */
export function openDevice(path: string, reader: string = CAT): DeviceReader {
	const child: ChildProcess = spawn(reader, [path], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	const out = child.stdout;
	if (out === null) throw new Error("the reader has no stdout");
	child.on("error", (error) => out.destroy(error));
	return {
		events: out as AsyncIterable<Buffer>,
		close: () => {
			if (child.exitCode === null && child.signalCode === null)
				child.kill("SIGTERM");
		},
	};
}

export interface PowerOptions {
	paths: string[];
	open(path: string): DeviceReader;
	now(): number;
	setTimer(ms: number, fn: () => void): () => void;
	onShort(): void;
	onDouble(): void;
}

export interface PowerHandle {
	/** Closes every device and drops an open double-press window: neither an approval nor a poweroff runs after this. */
	stop(): void;
	/** Resolves after `stop()` once the devices are closed; rejects when a device ends or fails on its own. */
	finished: Promise<void>;
}

export function startPower(opts: PowerOptions): PowerHandle {
	let stopped = false;
	// Set when a reader ends or fails on its own: the other readers are closed and nothing runs any more, as after stop().
	let failed = false;
	const readers = opts.paths.map((path) => opts.open(path));
	const closeAll = () => {
		for (const reader of readers) reader.close();
	};
	const fail = () => {
		if (stopped || failed) return;
		failed = true;
		closeAll();
	};
	// A reader that ends or errors before stop() (an unplug, a read error, its process exiting or crashing) fails the service
	// at once, also when another device is still open: then systemd restarts it (Restart=on-failure) and a button that cannot
	// be read is not silently ignored. watchButton alone would wait for every device to end.
	const guard = async function* (events: AsyncIterable<Buffer>) {
		try {
			yield* events;
		} catch (error) {
			fail();
			throw error;
		}
		fail();
		if (failed) throw new Error("the input device ended");
	};
	const finished = watchButton(
		readers.map((r) => guard(r.events)),
		{
			now: opts.now,
			setTimer: opts.setTimer,
			// A window that ends while the service is stopping or failing must not run anything.
			onShort: () => {
				if (!stopped && !failed) opts.onShort();
			},
			onDouble: () => {
				if (!stopped && !failed) opts.onDouble();
			},
		},
	).then(
		() => {
			if (!stopped) throw new Error("the input device ended");
		},
		(error: unknown) => {
			// Closing the readers may end a stream with an error (a destroyed pipe): that is the stop, not a failure.
			if (failed || !stopped) throw error;
		},
	);
	return {
		stop: () => {
			stopped = true;
			closeAll();
		},
		finished,
	};
}
