import { createServer, type Server, type Socket } from "node:net";
import { z } from "zod";
import {
	STATE_MAPPER,
	STATE_MAPPER_DEVICE,
	type StateLockConfig,
	UNLOCKED_TARGET,
} from "./config.js";
import { luksSecretOf } from "./recovery.js";

// neo-unlock-open: the root half of the unlock (docs/superpowers/specs/2026-11-26-state-encryption-design.md, 3). Socket
// activated, one JSON line per connection, answers whether the LUKS volume opened. The password is the one secret of this
// feature: it arrives on the socket, goes to cryptsetup on stdin and nowhere else. It is never in argv, the environment, a
// log line, an error message or the attempts file.
//
// ponytail: Node has no SO_PEERCRED, so there is no per-connection identity check. The socket (root:neo-unlock 0660 in a
// root:neo-unlock 0750 directory) is the only access control: root, the lock page's DynamicUser and the neo-unlock group.

/** A request is at most this many bytes (counted before anything is parsed). */
export const OPEN_MAX_REQUEST_BYTES = 1024;
/** From accepting a connection to the request line being complete. */
export const OPEN_READ_TIMEOUT_MS = 5_000;
/** The process ends after this long without a connection; socket activation starts it again. */
export const OPEN_IDLE_EXIT_MS = 60_000;

const CRYPTSETUP = "/usr/sbin/cryptsetup";
const SYSTEMCTL = "/usr/bin/systemctl";

export const OpenRequest = z.object({
	op: z.literal("open"),
	secret: z.string().min(1).max(512),
	/** Who asked: an IP address, `ssh:<ip>` or `console`. Only a short token of safe characters. */
	source: z.string().regex(/^[A-Za-z0-9:._%-]{1,64}$/),
});
export type OpenRequest = z.infer<typeof OpenRequest>;

export type OpenResult = "opened" | "wrong" | "busy" | "already-open" | "error";
export interface OpenResponse {
	result: OpenResult;
	message?: string;
}

export interface Attempt {
	at: string;
	source: string;
	result: OpenResult;
}

export interface RunOptions {
	/** Written to the child's stdin and then closed. Never put in argv or the environment. */
	stdin?: string;
}
/** Runs a command with a fixed argv; resolves with its exit code (a spawn failure rejects). stdout and stderr are discarded. */
export type Run = (
	cmd: string,
	args: readonly string[],
	opts?: RunOptions,
) => Promise<{ code: number }>;

export interface OpenDeps {
	readConfig: () => Promise<StateLockConfig | null>;
	run: Run;
	/** Whether a path exists (used for /dev/mapper/neo-state). */
	exists: (path: string) => Promise<boolean>;
	/** Appends one line (without the newline) to /run/neo-unlock/attempts. */
	appendAttempt: (line: string) => Promise<void>;
	now: () => Date;
	/** One journal line per request: source and result only. */
	audit: (line: string) => void;
}

/** The argv of `cryptsetup open`: the secret is on stdin (`--key-file=-`, which does not stop at a newline). */
export function cryptsetupOpenArgs(partUuid: string): string[] {
	return [
		"open",
		"--type",
		"luks2",
		"--allow-discards",
		"--key-file=-",
		`/dev/disk/by-partuuid/${partUuid.toLowerCase()}`,
		STATE_MAPPER,
	];
}

export const startTargetArgs = [
	"start",
	"--no-block",
	UNLOCKED_TARGET,
] as const;

/**
 * The request handler: `handle(raw)` takes the parsed JSON of one request line and returns the answer. One open at a time
 * (`busy` for a second request while the first runs). Records one attempt line per request that named a source.
 */
export function createOpenHandler(deps: OpenDeps): {
	handle: (raw: unknown) => Promise<OpenResponse>;
} {
	let opening = false;

	const record = async (source: string, result: OpenResult): Promise<void> => {
		const attempt: Attempt = { at: deps.now().toISOString(), source, result };
		deps.audit(`unlock source=${source} result=${result}`);
		try {
			await deps.appendAttempt(JSON.stringify(attempt));
		} catch {
			deps.audit("unlock attempts file not written");
		}
	};

	const startTarget = async (): Promise<boolean> => {
		try {
			const r = await deps.run(SYSTEMCTL, startTargetArgs);
			return r.code === 0;
		} catch {
			return false;
		}
	};

	const handle = async (raw: unknown): Promise<OpenResponse> => {
		const parsed = OpenRequest.safeParse(raw);
		if (!parsed.success) {
			deps.audit("unlock request refused: malformed");
			return { result: "error", message: "malformed request" };
		}
		const { secret, source } = parsed.data;

		const finish = async (response: OpenResponse): Promise<OpenResponse> => {
			await record(source, response.result);
			return response;
		};

		if (opening) return finish({ result: "busy" });
		opening = true;
		try {
			let config: StateLockConfig | null;
			try {
				config = await deps.readConfig();
			} catch {
				return finish({
					result: "error",
					message: "state lock config is invalid",
				});
			}
			if (config === null)
				return finish({
					result: "error",
					message: "state lock not configured",
				});

			if (await deps.exists(STATE_MAPPER_DEVICE)) {
				// Already open (a second tab, a retry): make sure the target runs, never touch the volume again.
				const started = await startTarget();
				return finish(
					started
						? { result: "already-open" }
						: {
								result: "error",
								message: "the volume is open but the target did not start",
							},
				);
			}

			let code: number;
			try {
				code = (
					await deps.run(CRYPTSETUP, cryptsetupOpenArgs(config.partUuid), {
						// the recovery key as the kit prints it opens keyslot 1 as its 56 characters; one typed text is one try
						stdin: luksSecretOf(secret),
					})
				).code;
			} catch {
				return finish({
					result: "error",
					message: "cryptsetup could not be run",
				});
			}
			if (code === 2) return finish({ result: "wrong" });
			if (code !== 0) {
				// 5: the mapping appeared between our check and the open (another path won); anything else is a real failure.
				if (code === 5 && (await deps.exists(STATE_MAPPER_DEVICE))) {
					await startTarget();
					return finish({ result: "already-open" });
				}
				return finish({
					result: "error",
					message: `cryptsetup failed (exit ${code})`,
				});
			}
			const started = await startTarget();
			return finish(
				started
					? { result: "opened" }
					: {
							result: "error",
							message: "the volume is open but the target did not start",
						},
			);
		} finally {
			opening = false;
		}
	};

	return { handle };
}

export interface OpenServer {
	server: Server;
	/** Open connections. */
	active: () => number;
	lastActivity: () => number;
}

/**
 * The socket server: one request line (at most 1 KiB, newline terminated or ended by EOF) per connection, one answer line.
 * An oversize, unparseable or too slow request is closed without running anything.
 */
export function createOpenServer(
	deps: OpenDeps,
	opts: { clock?: () => number; readTimeoutMs?: number } = {},
): OpenServer {
	const clock = opts.clock ?? Date.now;
	const readTimeoutMs = opts.readTimeoutMs ?? OPEN_READ_TIMEOUT_MS;
	const { handle } = createOpenHandler(deps);
	let active = 0;
	let last = clock();

	const server = createServer({ allowHalfOpen: true }, (socket: Socket) => {
		active++;
		last = clock();
		const chunks: Buffer[] = [];
		let size = 0;
		let done = false;

		const timer = setTimeout(() => socket.destroy(), readTimeoutMs);
		socket.on("close", () => {
			clearTimeout(timer);
			active--;
			last = clock();
		});
		socket.on("error", () => socket.destroy());

		const process_ = (line: Buffer): void => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			let raw: unknown;
			try {
				raw = JSON.parse(line.toString("utf8"));
			} catch {
				socket.destroy();
				return;
			}
			handle(raw).then(
				(response) => socket.end(`${JSON.stringify(response)}\n`),
				() =>
					socket.end(
						`${JSON.stringify({ result: "error", message: "internal error" })}\n`,
					),
			);
		};

		socket.on("data", (chunk: Buffer) => {
			if (done) return;
			size += chunk.length;
			if (size > OPEN_MAX_REQUEST_BYTES) {
				done = true;
				chunks.length = 0;
				socket.destroy();
				return;
			}
			chunks.push(chunk);
			const buf = Buffer.concat(chunks);
			const nl = buf.indexOf(0x0a);
			if (nl >= 0) process_(buf.subarray(0, nl));
		});
		socket.on("end", () => {
			if (!done && size > 0) process_(Buffer.concat(chunks));
		});
	});

	return { server, active: () => active, lastActivity: () => last };
}
