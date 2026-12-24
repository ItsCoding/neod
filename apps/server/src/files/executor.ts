import { connect } from "node:net";
import { PassThrough, Readable, Writable } from "node:stream";
import { serve } from "./helper.js";
import { createOps, type Ops, type OpsOptions } from "./ops.js";
import {
	type FsErrorCode,
	HEADER_MARK,
	type HelperHeader,
	type HelperRequest,
} from "./protocol.js";

/** The helper could not be reached or gave no answer (the socket is not there, the process died): not a file system error. */
export class HelperUnavailable extends Error {
	/**
	 * Set when this is not the other end's silence: the call never started for a reason of neod's own, or the other end
	 * answered and neod was turned away. A sentence for the owner, without paths or keys.
	 */
	readonly own: string | undefined;
	/** What kind of failure it was and what to do, in neod's words, for a page that has a title of its own. */
	readonly why: string | undefined;

	constructor(
		message: string,
		options?: ErrorOptions & { own?: string; why?: string },
	) {
		super(message, options);
		this.name = "HelperUnavailable";
		this.own = options?.own;
		this.why = options?.why;
	}
}

/**
 * A call that ended while a change was on its way: no answer says whether it was made. The message is the sentence that says
 * so, for the owner.
 */
export class HelperUnsettled extends HelperUnavailable {
	constructor(message: string) {
		super(message);
		this.name = "HelperUnsettled";
	}
}

/** One running helper call. */
export interface HelperCall {
	/** The helper's answer. Rejects with `HelperUnavailable` when it ended without one. */
	header: Promise<HelperHeader>;
	/** What follows the header on stdout (the bytes of a file being read). */
	body: Readable;
	/** Where the request's body goes (a file being saved or uploaded); `end()` it when all is written. */
	stdin: Writable;
	/** Stops the helper now: a half-written upload is removed by the helper itself. */
	abort(): void;
	/** Resolves with the exit code when the helper is gone. */
	exited: Promise<number | null>;
}

/** Starts the file helper for one request. */
export interface FilesExecutor {
	start(request: HelperRequest): Promise<HelperCall>;
}

/** A line that is not the header (a banner) may be this long. */
export const MAX_NOISE_BYTES = 1024 * 1024;
/**
 * The header line itself: a listing of 20 000 entries is in it (about 120 bytes of JSON each, up to 500 with long or
 * non-ASCII names), so it may be much longer than noise.
 */
export const MAX_HEADER_BYTES = 16 * 1024 * 1024;

/** True when `text` (from `from`) has more than `limit` objects and arrays outside strings. Linear, and stops at the limit. */
export function tooStructured(
	text: string,
	from: number,
	limit: number,
): boolean {
	let count = 0;
	let inString = false;
	for (let i = from; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (inString) {
			if (c === 92) i++;
			else if (c === 34) inString = false;
		} else if (c === 34) inString = true;
		else if ((c === 123 || c === 91) && ++count > limit) return true;
	}
	return false;
}

/** Finds the header line in the helper's output; whatever comes after it stays readable on the stream. */
export function awaitHeader(
	stdout: Readable,
	lastWords: () => string,
	exited?: Promise<unknown>,
	/** Awaited (with a limit) before `lastWords` is asked: the process's last words come with its exit, after its output ended. */
	beforeWords?: Promise<unknown>,
	/** Tighter limits than the defaults, for a helper that is not trusted (a machine's). */
	limits: { noise?: number; header?: number; structural?: number } = {},
): Promise<HelperHeader> {
	const answer = new Promise<HelperHeader>((resolve, reject) => {
		let parts: Buffer[] = [];
		let partsLength = 0;
		let isHeader: boolean | undefined;
		const stop = () => {
			stdout.off("data", onData);
			stdout.off("end", onEnd);
			stdout.off("error", onError);
		};
		const onEnd = () => {
			stop();
			const fail = () => {
				const words = lastWords();
				reject(
					new HelperUnavailable(
						words === "" ? "The file helper gave no answer" : words,
					),
				);
			};
			if (!beforeWords) return fail();
			let timer: ReturnType<typeof setTimeout> | undefined;
			void Promise.race([
				beforeWords,
				new Promise((done) => {
					timer = setTimeout(done, 2000);
				}),
			]).then(() => {
				clearTimeout(timer);
				fail();
			});
		};
		const onError = (error: Error) => {
			stop();
			reject(new HelperUnavailable(error.message));
		};
		function onData(chunk: Buffer) {
			let from = 0;
			for (;;) {
				const at = chunk.indexOf(10, from);
				if (at < 0) {
					// No end of line yet: keep the piece, and look for the newline only in what comes next.
					const rest = chunk.subarray(from);
					parts.push(rest);
					partsLength += rest.length;
					if (isHeader === undefined && partsLength >= HEADER_MARK.length) {
						isHeader =
							Buffer.concat(parts)
								.subarray(0, HEADER_MARK.length)
								.toString("utf8") === HEADER_MARK;
					}
					if (
						partsLength >
						(isHeader
							? (limits.header ?? MAX_HEADER_BYTES)
							: (limits.noise ?? MAX_NOISE_BYTES))
					) {
						stop();
						reject(
							new HelperUnavailable("The file helper's answer is garbled"),
						);
					}
					return;
				}
				parts.push(chunk.subarray(from, at));
				const line = Buffer.concat(parts).toString("utf8");
				parts = [];
				partsLength = 0;
				isHeader = undefined;
				from = at + 1;
				// A banner or a message of the login shell comes before the header: not ours.
				if (!line.startsWith(HEADER_MARK)) continue;
				stop();
				stdout.pause();
				const rest = chunk.subarray(from);
				if (rest.length > 0) stdout.unshift(rest);
				try {
					// Parsing costs memory per `{` and `[` (about 40 to 100 bytes each, and the output check more): count them first.
					if (
						limits.structural !== undefined &&
						tooStructured(line, HEADER_MARK.length, limits.structural)
					) {
						reject(
							new HelperUnavailable("The file helper's answer is too complex"),
						);
						return;
					}
					resolve(JSON.parse(line.slice(HEADER_MARK.length)) as HelperHeader);
				} catch {
					reject(new HelperUnavailable("The file helper's answer is garbled"));
				}
				return;
			}
		}
		stdout.on("data", onData);
		// A process that is gone without an answer (killed, or the connection dropped before the helper answered).
		void exited?.then(onEnd);
		stdout.once("end", onEnd);
		stdout.once("error", onError);
	});
	// A caller that stopped waiting (it aborted the call) must not turn the rejection into an unhandled one.
	answer.catch(() => {});
	return answer;
}

export const requestLine = (request: HelperRequest) =>
	`${JSON.stringify(request)}\n`;

/**
 * Runs the helper in this process, on a `root` directory or on the whole file system: for the mock host and the tests.
 * The same request/answer protocol as the real helper, so everything above this is exercised the same way.
 */
export function createLocalExecutor(
	options: OpsOptions & { ops?: Ops } = {},
): FilesExecutor {
	const ops = options.ops ?? createOps(options);
	return {
		async start(request) {
			const stdin = new PassThrough();
			const stdout = new PassThrough();
			stdin.write(requestLine(request));
			const exited = serve(stdin, stdout, ops).then((code) => {
				stdout.end();
				return code;
			});
			// As with the socket: a call that is stopped before the answer (no `end`, only `close`) must not wait for ever.
			const closed = new Promise<void>((done) => stdout.once("close", done));
			return {
				header: awaitHeader(stdout, () => "", closed),
				body: stdout,
				stdin,
				abort() {
					// The helper sees the end of its input before the announced size, or an error: it removes its temporary file.
					stdin.destroy();
					stdout.destroy();
				},
				exited,
			};
		},
	};
}

export interface SocketExecutorOptions {
	/** The unix socket of a neo-files-*.socket unit. */
	path: string;
	/** What to call the service in a message ("the file service for the host", ...). */
	label: string;
	/** The unit to look at when it is not there. */
	unit: string;
}

/**
 * Talks to a helper that systemd starts per connection (socket activation, `Accept=yes`): one connection is one call, and
 * the connected socket is the helper's stdin and stdout. The file bytes go straight between the browser's request and
 * this socket, with no ssh in between.
 */
export function createSocketExecutor(
	options: SocketExecutorOptions,
): FilesExecutor {
	return {
		start(request) {
			return new Promise<HelperCall>((resolve, reject) => {
				const socket = connect({ path: options.path, allowHalfOpen: true });
				const failed = (error: NodeJS.ErrnoException) => {
					socket.destroy();
					reject(
						new HelperUnavailable(
							error.code === "EACCES"
								? `The server may not use ${options.label} (the socket ${options.path} is closed to it)`
								: `${options.label} is not running (sudo systemctl status ${options.unit})`,
						),
					);
				};
				socket.once("error", failed);
				socket.once("connect", () => {
					socket.off("error", failed);
					// Later errors reach the caller through the header, the body or `exited`.
					socket.on("error", () => {});
					// The helper is done when it hangs up; end our side too, so `close` follows.
					socket.once("end", () => socket.end());
					const exited = new Promise<number | null>((done) => {
						socket.once("close", () => done(null));
					});
					// The request's body goes into the socket; ending it only closes our writing side (the helper still answers).
					const stdin = new Writable({
						write: (chunk, _encoding, done) => {
							socket.write(chunk, done);
						},
						final: (done) => {
							socket.end(done);
						},
						destroy(error, done) {
							// Destroyed after a clean end (a finished pipeline): the connection is still the answer's.
							if (!this.writableFinished) socket.destroy();
							done(error);
						},
					});
					socket.write(requestLine(request));
					resolve({
						header: awaitHeader(
							socket,
							() => `${options.label} gave no answer`,
							exited,
						),
						body: socket,
						stdin,
						abort() {
							// The helper sees the connection break before the announced size and removes its temporary file.
							socket.destroy();
						},
						exited,
					});
				});
			});
		},
	};
}

/** True when `path` is `root` or below it. */
export const isWithin = (path: string, root: string) =>
	path === root || path.startsWith(`${root}/`);

/**
 * One path space, two helpers: the folders in `rootPaths` (shares, stacks, images) go to `roots`, which runs as the neo
 * user in a sandbox that sees the live mounts; everything else goes to `host`, which runs as the login user.
 */
export function createRoutingExecutor(options: {
	host: FilesExecutor;
	roots: FilesExecutor;
	rootPaths: string[];
}): FilesExecutor {
	const inRoots = (path: string) =>
		options.rootPaths.some((root) => isWithin(path, root));
	return {
		start(request) {
			switch (request.op) {
				// where links lead is asked as the login user: the other helper is bound to the folders it serves
				case "home":
				case "resolve":
					return options.host.start(request);
				case "rename":
					if (inRoots(request.from) !== inRoots(request.to)) {
						return Promise.resolve(
							refused(
								"CROSS_DEVICE",
								"A file cannot be moved between these places here: download it and upload it again",
							),
						);
					}
					return (inRoots(request.from) ? options.roots : options.host).start(
						request,
					);
				case "copy":
					if (inRoots(request.from) !== inRoots(request.to)) {
						return Promise.resolve(
							refused(
								"CROSS_DEVICE",
								"A file cannot be copied between these places here: download it and upload it again",
							),
						);
					}
					return (inRoots(request.from) ? options.roots : options.host).start(
						request,
					);
				case "upload":
				case "archive":
					return (inRoots(request.dir) ? options.roots : options.host).start(
						request,
					);
				default:
					return (inRoots(request.path) ? options.roots : options.host).start(
						request,
					);
			}
		},
	};
}

/** A call that was answered without asking a helper. */
function refused(code: FsErrorCode, message: string): HelperCall {
	const stdin = new PassThrough();
	return {
		header: Promise.resolve({ ok: false, code, message }),
		body: Readable.from([]),
		stdin,
		abort: () => stdin.destroy(),
		exited: Promise.resolve(0),
	};
}
