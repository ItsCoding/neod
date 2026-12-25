import { createHash, timingSafeEqual } from "node:crypto";
import { chmod, unlink } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { luksSecretOf, parseRecoveryKey } from "../statelock/recovery.js";
import { checkNewPassword, type NewPasswordProblem } from "./new-password.js";
import { PB_OPEN_SOCKET } from "./paths.js";

// The opener of the unlock environment: the one process (root, in the initramfs) that opens the LUKS volume. Everything that wants it open
// (the lock page, the ssh menu, the console prompt) sends it one JSON line per try. The secret goes to cryptsetup on stdin and nowhere else:
// not into argv, not into the environment, not into a log or an attempt line, not into an answer. Node built-ins and files of the preboot
// image only (imports.test.ts).

/** The answers of one try. The same names as UnlockResult in @neo/shared (opener.test.ts checks that). */
export type OpenResult =
	"opened" | "wrong" | "busy" | "already-open" | "rate-limited" | "error";

/** What this boot asks for: the password of the volume (unlock), or a new one for the in-place encryption (set-password, plan T31). */
export type OpenerMode = "unlock" | "set-password";

export interface OpenAnswer {
	result: OpenResult;
	retryAfterS?: number;
	/** set-password only: the rule that a refused password broke. */
	reason?: NewPasswordProblem;
	/** set-password only: the encryption was interrupted and may have changed the disk; the program starts again and asks again (or unlocks). */
	restart?: true;
	/** Echo of the request's `id`, so a connection that carries several requests can match the answers. */
	id?: string | number;
}

export type OpenState = "locked" | "opening" | "opened";

/**
 * The one-time code of an in-place encryption request (docs/encrypt-in-place.md): 16 letters and digits (80 bits, shown as four groups of four),
 * typed with or without dashes, in any case. `neo-preboot inplace encrypt` shows it once and keeps only `sha256:` + the hex SHA-256 of the 16
 * characters (inplace.json, then the boot script's /run/neo-preboot/code.hash). At 80 bits the unsalted hash is useless offline, so reading the record
 * does not give the code away (it is still not for pasting). The page and the ssh menu send the code with the new password; the console does not.
 */
export const normalizeCode = (code: string): string =>
	code.toUpperCase().replace(/[^A-Z0-9]/g, "");
export const hashCode = (code: string): string =>
	`sha256:${createHash("sha256").update(normalizeCode(code)).digest("hex")}`;
/** Whether `code` is the code `expected` (a `sha256:<hex>` string) stands for. Constant time on the digest. */
export function codeMatches(expected: string, code: string): boolean {
	const a = Buffer.from(hashCode(code));
	const b = Buffer.from(expected);
	return a.length === b.length && timingSafeEqual(a, b);
}

export interface OpenedInfo {
	/** ISO time. */
	at: string;
	source: string;
	/** The volume was opened with the recovery key, not the password. */
	recovered: boolean;
}

export interface OpenerDeps {
	/** The LUKS device (/dev/disk/by-partuuid/<uuid>). */
	device: string;
	mapper: "neo-root";
	/** Runs cryptsetup with these arguments and the text on its stdin; resolves with the exit code. Never given the secret in `args`. */
	cryptsetup(args: string[], stdin: string): Promise<number>;
	/** Appends one line (no newline) to /run/neo-preboot/attempts. */
	appendAttempt(line: string): Promise<void>;
	now(): number;
	/** Whether the device is in the middle of an in-place encryption pass (the password must then be kept for `--resume-only`, O9). */
	isReencrypting(): Promise<boolean>;
	writeResumeKey(secret: string): Promise<void>;
	/** At most `max` wrong tries from all network sources together within `windowMs`; then every network try is refused until the window passes. */
	global: { max: number; windowMs: number };
	/** Whether /dev/mapper/neo-root exists (the volume was opened some other way). */
	mapperExists?(): Promise<boolean>;
	writeOpened?(info: OpenedInfo): Promise<void>;
	/** What this process asks for. Default `unlock`. */
	mode?: OpenerMode;
	/**
	 * set-password mode: starts the in-place encryption with the chosen password (fsck, shrink, `cryptsetup reencrypt --init-only`) and resolves
	 * true when the volume is encrypted and open. `"restart"`: the script ended without an answer of its own, the disk may already be changed, and
	 * the program starts again and decides from the disk (the answer says so: `restart`). false: refused, nothing changed. The password goes to that
	 * program's stdin and nowhere else.
	 */
	setPassword?(password: string): Promise<boolean | "restart">;
	/**
	 * set-password mode: `sha256:<hex>` of the request's one-time code. Every request that does not come from the console must carry the code;
	 * without a hash (none was left, or it is malformed) no network request is accepted at all (fail closed). The console is the keyboard at the machine.
	 */
	codeHash?: string | null;
	/** Defaults to /run/neo-preboot/open.sock. */
	socketPath?: string;
	/** A line of diagnostics. Never a secret. */
	log?(line: string): void;
}

const SOURCE = /^[A-Za-z0-9:._%-]{1,64}$/;
const MAX_SECRET = 2048;
const MAX_LINE = MAX_SECRET + 512;
/** Lines of the attempts file that are not `opened` or `wrong` (busy, rate-limited, ...): a flood must not fill the tmpfs. */
const MAX_NOISE_LINES = 500;

export const CRYPTSETUP_OPEN_ARGS = (
	device: string,
	mapper: string,
): string[] => [
	"open",
	"--type",
	"luks2",
	"--allow-discards",
	"--key-file=-",
	device,
	mapper,
];

interface Request {
	op: "open" | "status" | "set-password";
	secret?: string;
	source?: string;
	/** set-password only: the one-time code of the request. */
	code?: string;
	id?: string | number;
}

const MAX_CODE = 64;

function parseRequest(line: string): Request | null {
	let v: unknown;
	try {
		v = JSON.parse(line);
	} catch {
		return null;
	}
	if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
	const o = v as Record<string, unknown>;
	const id =
		typeof o.id === "string" || typeof o.id === "number" ? o.id : undefined;
	if (o.op === "status")
		return { op: "status", ...(id !== undefined && { id }) };
	if (o.op !== "open" && o.op !== "set-password") return null;
	if (
		typeof o.secret !== "string" ||
		o.secret.length === 0 ||
		o.secret.length > MAX_SECRET
	)
		return null;
	if (typeof o.source !== "string" || !SOURCE.test(o.source)) return null;
	if (
		o.code !== undefined &&
		(typeof o.code !== "string" || o.code.length > MAX_CODE)
	)
		return null;
	return {
		op: o.op,
		secret: o.secret,
		source: o.source,
		...(typeof o.code === "string" && { code: o.code }),
		...(id !== undefined && { id }),
	};
}

export interface Opener {
	/** One request in, one answer out. `network`: the request came from a connection that must never claim to be the console. */
	handle(
		line: string,
		network: boolean,
	): Promise<
		OpenAnswer | { state: OpenState; mode: OpenerMode; id?: string | number }
	>;
	state(): OpenState;
	/** Resolves after the first `opened`, or when the mapper appears by another way. */
	done: Promise<OpenedInfo>;
	close(): void;
}

export function createOpener(deps: OpenerDeps): Opener {
	let state: OpenState = "locked";
	const mode: OpenerMode = deps.mode ?? "unlock";
	let passwordTaken = false;
	let failures: number[] = [];
	let noiseLines = 0;
	let resolveDone: (i: OpenedInfo) => void = () => {};
	const done = new Promise<OpenedInfo>((r) => {
		resolveDone = r;
	});
	let watch: NodeJS.Timeout | undefined;

	const finish = (info: OpenedInfo) => {
		state = "opened";
		if (watch) clearInterval(watch);
		resolveDone(info);
	};

	if (deps.mapperExists) {
		const exists = deps.mapperExists;
		watch = setInterval(() => {
			if (state === "opened") return;
			exists().then(
				(yes) => {
					if (yes && state !== "opened")
						finish({
							at: new Date(deps.now()).toISOString(),
							source: "other",
							recovered: false,
						});
				},
				() => {},
			);
		}, 1000);
		watch.unref();
	}

	const record = async (source: string, result: OpenResult) => {
		if (result !== "opened" && result !== "wrong") {
			if (noiseLines >= MAX_NOISE_LINES) return;
			noiseLines++;
		}
		const line = JSON.stringify({
			at: new Date(deps.now()).toISOString(),
			source,
			result,
		});
		try {
			await deps.appendAttempt(line);
		} catch {
			deps.log?.("could not append to the attempts file");
		}
	};

	const handle: Opener["handle"] = async (line, network) => {
		const req = parseRequest(line);
		if (!req) return { result: "error" };
		const withId = <T extends object>(a: T): T & { id?: string | number } =>
			req.id !== undefined ? { ...a, id: req.id } : a;
		if (req.op === "status") return withId({ state, mode });
		const source = req.source as string;
		// A connection that carries network tries must not claim to be the console: the console is exempt from the global limit.
		if (network && source === "console") return withId({ result: "error" });
		const isNetwork = source !== "console";
		const answer = async (
			result: OpenResult,
			retryAfterS?: number,
			reason?: NewPasswordProblem,
		): Promise<OpenAnswer> => {
			await record(source, result);
			return withId({
				result,
				...(retryAfterS !== undefined && { retryAfterS }),
				...(reason !== undefined && { reason }),
			});
		};

		if (req.op === "set-password") {
			// One request per boot, whatever its outcome: a second one is refused (a failed try ends the program: main.ts lets the boot go on plain after a refusal).
			if (mode !== "set-password" || !deps.setPassword) return answer("error");
			if (state === "opened" || passwordTaken) return answer("busy");
			// The page and the ssh menu need the one-time code of the request (the console is the keyboard at the machine: physical presence counts).
			// A wrong code is a wrong try like a wrong unlock password: the same global limit, and the page's own per-address limit.
			if (isNetwork) {
				const t = deps.now();
				failures = failures.filter((f) => f > t - deps.global.windowMs);
				if (failures.length >= deps.global.max) {
					const last = failures[failures.length - 1] as number;
					return answer(
						"rate-limited",
						Math.max(1, Math.ceil((last + deps.global.windowMs - t) / 1000)),
					);
				}
				if (!deps.codeHash) {
					deps.log?.(
						"no one-time code is known: only the console may set the password",
					);
					return answer("error");
				}
				if (req.code === undefined || !codeMatches(deps.codeHash, req.code)) {
					failures.push(t);
					return answer("wrong");
				}
			}
			const problem = checkNewPassword(req.secret as string);
			if (problem) return answer("error", undefined, problem);
			passwordTaken = true;
			state = "opening";
			let ok: boolean | "restart" = false;
			try {
				ok = await deps.setPassword(req.secret as string);
			} catch {
				ok = false;
			}
			if (ok !== true) {
				state = "locked";
				const a = await answer("error");
				return ok === "restart" ? { ...a, restart: true } : a;
			}
			const info: OpenedInfo = {
				at: new Date(deps.now()).toISOString(),
				source,
				recovered: false,
			};
			try {
				await deps.writeOpened?.(info);
			} catch {
				deps.log?.("could not write the opened marker");
			}
			const a = await answer("opened");
			finish(info);
			return a;
		}
		if (mode === "set-password") return answer("error");

		if (state === "opened") return answer("already-open");
		if (isNetwork) {
			const t = deps.now();
			failures = failures.filter((f) => f > t - deps.global.windowMs);
			if (failures.length >= deps.global.max) {
				const last = failures[failures.length - 1] as number;
				return answer(
					"rate-limited",
					Math.max(1, Math.ceil((last + deps.global.windowMs - t) / 1000)),
				);
			}
		}
		if (state === "opening") return answer("busy");

		state = "opening";
		const secret = luksSecretOf(req.secret as string);
		const recovered = parseRecoveryKey(req.secret as string) !== null;
		let code: number;
		try {
			code = await deps.cryptsetup(
				CRYPTSETUP_OPEN_ARGS(deps.device, deps.mapper),
				secret,
			);
		} catch {
			code = -1;
		}
		if (code === 0) {
			try {
				if (await deps.isReencrypting()) await deps.writeResumeKey(secret);
			} catch {
				// The volume is open and the system can start; the pass just cannot resume on its own until the next unlock.
				deps.log?.("could not keep the password for the encryption pass");
			}
			const info: OpenedInfo = {
				at: new Date(deps.now()).toISOString(),
				source,
				recovered,
			};
			try {
				await deps.writeOpened?.(info);
			} catch {
				deps.log?.("could not write the opened marker");
			}
			const a = await answer("opened");
			finish(info);
			return a;
		}
		state = "locked";
		if (code === 2) {
			if (isNetwork) failures.push(deps.now());
			return answer("wrong");
		}
		return answer("error");
	};

	return {
		handle,
		state: () => state,
		done,
		close: () => {
			if (watch) clearInterval(watch);
		},
	};
}

/** The answers on their way out: `drain` must see them written before the page processes are stopped (they relay the answer to the browser). */
interface Outbox {
	writes: Set<Promise<void>>;
	/** An `opened` answer went to a page process: it still has to put it on the wire to the browser. */
	relayPending: boolean;
}

/** Serves the lines of a stream: one JSON answer line for each request line, answers in the order the requests were finished. */
function serve(
	opener: Opener,
	socket: Socket,
	network: boolean,
	outbox: Outbox,
): void {
	let buffer = "";
	socket.setEncoding("utf8");
	socket.on("error", () => socket.destroy());
	const reply = (a: object): Promise<void> =>
		new Promise((resolve) => {
			if (socket.destroyed) return resolve();
			if (network && "result" in a && a.result === "opened")
				outbox.relayPending = true;
			socket.write(`${JSON.stringify(a)}\n`, () => resolve());
		});
	socket.on("data", (chunk: string) => {
		buffer += chunk;
		for (;;) {
			const nl = buffer.indexOf("\n");
			if (nl < 0) break;
			const line = buffer.slice(0, nl);
			buffer = buffer.slice(nl + 1);
			const w = opener
				.handle(line, network)
				.then(reply, () => reply({ result: "error" }))
				.finally(() => outbox.writes.delete(w));
			outbox.writes.add(w);
		}
		if (buffer.length > MAX_LINE) {
			socket.write(`${JSON.stringify({ result: "error" })}\n`);
			socket.destroy();
		}
	});
}

export interface StartedOpener {
	server: Server;
	opener: Opener;
	/** Serves an already connected stream (the socket pair of the page child). Its tries are network tries: never the console. */
	attach(socket: Socket): void;
	done: Promise<OpenedInfo>;
	/**
	 * Resolves once every answer is written to its stream and, when an `opened` answer went to a page process, `graceMs` later (the page
	 * process needs a moment to answer the browser). Call it after `done` and before the page processes are stopped.
	 */
	drain(graceMs?: number): Promise<void>;
	close(): Promise<void>;
}

export function startOpener(deps: OpenerDeps): StartedOpener {
	const opener = createOpener(deps);
	const path = deps.socketPath ?? PB_OPEN_SOCKET;
	const outbox: Outbox = { writes: new Set(), relayPending: false };
	const server = createServer((socket) => serve(opener, socket, false, outbox));
	unlink(path)
		.catch(() => {})
		.then(() => {
			server.listen(path, () => {
				// The folder is 0700 root, so nobody else gets to the socket in between.
				chmod(path, 0o600).catch(() => {});
			});
		});
	return {
		server,
		opener,
		attach: (socket) => serve(opener, socket, true, outbox),
		done: opener.done,
		drain: async (graceMs = 1500) => {
			await Promise.allSettled([...outbox.writes]);
			if (outbox.relayPending) await new Promise((r) => setTimeout(r, graceMs));
		},
		close: () =>
			new Promise<void>((resolve) => {
				opener.close();
				server.close(() => resolve());
			}),
	};
}
