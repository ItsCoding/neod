import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { DockerDriver, JobSpec } from "@neo/host";
import {
	BOX_STACK_LIMITS,
	type BoxJobStatus,
	JobId,
	NeoError,
	type STACK_OPS,
	StackApplyResultWire,
	type StackApplyStartArgs,
	type StackApplyStarted,
	type StackUnitAction,
	StackUnitWire,
} from "@neo/shared";
import { readProgress, readStatus, writeStatus } from "../jobs/files.js";
import { INPUT_FILE, StackApplyParams } from "../jobs/kinds/stack-apply.js";
import { redact } from "../jobs/redact.js";
import { ownerOfName } from "../stacks/box-owner.js";
import { writeFileAtomic } from "../stacks/compose-file.js";
import type { StackRoots } from "../stacks/layout.js";
import type { AgentHandlers } from "./session.js";
import { APP_BUSY_TEXT, type StackLocks } from "./stack-locks.js";

// The `stack.*` and `job.*` operations of the agent. An apply is a `neo-job-<id>` unit of this box, started once per job id;
// box 1 follows it by id, over any number of connections. The job's folder is the claim of that id: whoever makes it (the start,
// or a cancel that came first) decides, so a late start of a deploy that box 1 gave up never runs.

const L = BOX_STACK_LIMITS;

/** Starts, stops and looks at the units of this box. */
export interface BoxUnits {
	start(spec: JobSpec): Promise<void>;
	/** Writes the status "cancelled" and returns when the unit has stopped. */
	cancel(id: string): Promise<void>;
	/** Whether the unit of this job runs. */
	active(id: string): Promise<boolean>;
}

export interface StackOpsDeps {
	roots: StackRoots;
	/** `/var/lib/neo/jobs` */
	jobsRoot: string;
	locks: StackLocks;
	units: BoxUnits;
	/** argv prefix of a job process (`node .../jobs/entry.js`). */
	entry: string[];
	/** The environment of the unit. */
	env?: Record<string, string>;
	docker?: DockerDriver;
	dockerHere?: () => boolean;
	arch?: string;
	clock?: () => number;
}

/** A job folder without a unit and without a status is still being started for this long. */
const STARTING_MS = 60_000;
/** Job folders that nobody forgot go after this long (I11). */
const KEEP_MS = 14 * 24 * 3_600_000;
const PARAMS = "params.json";
/** Written once `systemd-run` is through: from then on a job without a unit has ended. */
const STARTED = "started";
const KIND = "stack.apply";
const CANCELLED = "cancelled";
/** A piece of a log that still fits a line when every character is escaped. */
const LOG_PIECE = 128 * 1024;

export function createStackHandlers(
	deps: StackOpsDeps | undefined,
): AgentHandlers<typeof STACK_OPS> {
	const the = (): StackOpsDeps => {
		if (!deps)
			throw new NeoError("UNAVAILABLE", "Stacks are not available on this box");
		return deps;
	};
	const now = (): number => the().clock?.() ?? Date.now();
	const dirOf = (id: string): string => join(the().jobsRoot, JobId.parse(id));

	/**
	 * What a job folder holds: an apply of a stack (its params), a job of another kind, or no params that can be read (a
	 * start that was cut before they were written).
	 */
	const heldBy = (id: string) => {
		try {
			const text = readText(join(dirOf(id), PARAMS));
			const raw = text === null ? null : JSON.parse(text);
			if (typeof raw?.kind === "string" && raw.kind !== KIND) return "other";
			const parsed =
				raw?.kind === KIND ? StackApplyParams.safeParse(raw) : null;
			return parsed?.success ? parsed.data : "unreadable";
		} catch {
			return "unreadable";
		}
	};
	const paramsOf = (id: string) => {
		const held = heldBy(id);
		return typeof held === "string" ? null : held;
	};

	const dropInput = (id: string): void =>
		rmSync(join(dirOf(id), INPUT_FILE), { force: true });

	/** What this box knows of a job, from its folder and its unit. */
	async function statusOf(id: string): Promise<BoxJobStatus> {
		const dir = dirOf(id);
		const none = { step: null, percent: null, message: "" };
		if (!existsSync(dir)) return { state: "unknown", ...none };
		// the unit is asked first: a job that ends between the two reads is then seen with its status
		const active = await the().units.active(id);
		const status = readStatus(the().jobsRoot, id);
		const progress = readProgress(the().jobsRoot, id);
		const steps = progress?.steps ?? [];
		const at = (state: string) => steps.findIndex((s) => s.state === state);
		const last = steps.map((s) => s.state).lastIndexOf("done");
		const found =
			at("running") >= 0
				? at("running")
				: at("failed") >= 0
					? at("failed")
					: last;
		const where = {
			step: found >= 0 ? found : null,
			percent: progress?.progress ?? null,
			message: (progress?.message ?? "").slice(0, 500),
		};
		if (active)
			return {
				state: "running",
				...where,
				...(status?.message === CANCELLED ? { message: "Cancelling" } : {}),
			};
		if (!status) {
			const starting =
				!existsSync(join(dir, STARTED)) &&
				now() - statSync(dir).mtimeMs < STARTING_MS;
			if (starting) return { state: "running", ...where, message: "Starting" };
			dropInput(id);
			return { state: "interrupted", ...where };
		}
		dropInput(id);
		if (status.state === "succeeded") {
			const result = StackApplyResultWire.safeParse(status.result);
			return {
				state: "succeeded",
				...where,
				percent: 100,
				...(result.success ? { result: result.data } : {}),
			};
		}
		return {
			state: status.message === CANCELLED ? "cancelled" : "failed",
			...where,
			message: status.message.slice(0, 500),
		};
	}

	const jobFolders = (): string[] => {
		const root = the().jobsRoot;
		let names: string[] = [];
		try {
			names = readdirSync(root);
		} catch {
			return [];
		}
		return names.filter((name) => JobId.safeParse(name).success);
	};

	/** The apply jobs this box holds. */
	const jobIds = (): string[] =>
		jobFolders().filter((id) => paramsOf(id) !== null);

	const ageOf = (id: string): number => {
		try {
			return now() - statSync(dirOf(id)).mtimeMs;
		} catch {
			return 0;
		}
	};

	/** Old apply jobs, and what a cut start left behind; jobs of other kinds are not this handler's. */
	async function sweep(): Promise<void> {
		for (const id of jobFolders())
			if (
				heldBy(id) !== "other" &&
				ageOf(id) > KEEP_MS &&
				!(await the().units.active(id))
			)
				rmSync(dirOf(id), { recursive: true, force: true });
	}

	/** Claims the folder of a job id; false when it is taken. */
	const claim = (id: string): boolean => {
		mkdirSync(the().jobsRoot, { recursive: true, mode: 0o700 });
		try {
			mkdirSync(dirOf(id), { mode: 0o700 });
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
			throw error;
		}
	};

	const writeParams = (
		id: string,
		params: { stackId: string; name: string; action: StackUnitAction },
	): void =>
		writeFileAtomic(
			join(dirOf(id), PARAMS),
			JSON.stringify({ kind: KIND, ...params }),
			{ mode: 0o600, durable: true },
		);

	async function start(
		args: StackApplyStartArgs,
		body: Buffer,
	): Promise<{ started: boolean }> {
		let json: unknown;
		try {
			json = JSON.parse(body.toString("utf8"));
		} catch {
			json = null;
		}
		const input = StackUnitWire.safeParse(json);
		if (
			!input.success ||
			input.data.jobId !== args.jobId ||
			input.data.stackId !== args.stackId ||
			input.data.name !== args.name ||
			input.data.action !== args.action
		)
			throw new NeoError("INVALID", "The input of the deploy is not valid");
		const { jobId: id, stackId, name, action } = args;
		/** A repeated start of the same id, or a start after its cancel. */
		const again = (): { started: boolean } => {
			const status = readStatus(the().jobsRoot, id);
			if (
				status?.message === CANCELLED &&
				!existsSync(join(dirOf(id), STARTED))
			)
				throw new NeoError("CONFLICT", "This deploy was cancelled");
			return { started: false };
		};
		if (existsSync(dirOf(id))) return again();
		await sweep();
		// not the app lock: a container action that takes long holds the unit up, not the start
		return await the().locks.start(name, async () => {
			for (const other of jobIds()) {
				const params = paramsOf(other);
				if (other === id || !params) continue;
				if (params.name !== name && params.stackId !== stackId) continue;
				if ((await statusOf(other)).state === "running")
					throw new NeoError("CONFLICT", APP_BUSY_TEXT);
			}
			const owner = ownerOfName(the().roots.state, name);
			if (owner !== null && owner !== stackId)
				throw new NeoError(
					"CONFLICT",
					`The files of an app named ${name} on this box belong to another app`,
				);
			if (!claim(id)) return again();
			try {
				// first and durable: a folder with them is a job that can be followed, stopped and cleaned
				writeParams(id, { stackId, name, action });
				writeFileSync(join(dirOf(id), INPUT_FILE), body, {
					flag: "wx",
					mode: 0o600,
				});
				await the().units.start({
					id,
					argv: [...the().entry, KIND, id],
					readWritePaths: [the().roots.projects, the().roots.state],
					env: the().env ?? {},
				});
				writeFileSync(join(dirOf(id), STARTED), "", { mode: 0o600 });
			} catch (error) {
				dropInput(id);
				writeStatus(the().jobsRoot, id, {
					state: "failed",
					message: "The deploy could not be started",
					result: null,
				});
				writeFileSync(join(dirOf(id), STARTED), "", { mode: 0o600 });
				if (error instanceof NeoError) throw error;
				throw new NeoError("UNAVAILABLE", "The deploy could not be started");
			}
			return { started: true };
		});
	}

	return {
		"stack.check": async ({ name }) => {
			const d = the();
			const docker =
				d.docker && d.dockerHere?.() !== false ? d.docker : undefined;
			let project = false;
			let available = false;
			if (docker) {
				try {
					available = (await docker.info()).available;
					project =
						(await docker.containers({ project: name, all: true })).length > 0;
				} catch {
					available = false;
				}
			}
			return {
				docker: available,
				arch: d.arch ?? process.arch,
				folder: existsSync(join(d.roots.projects, name)),
				project,
				owner: ownerOfName(d.roots.state, name),
			};
		},

		"stack.apply.start": async (args) => {
			const d = the();
			if (!d.docker || d.dockerHere?.() === false)
				throw new NeoError("UNAVAILABLE", "Docker is not set up on this box");
			return {
				result: { ready: true as const },
				run: async (io) => {
					let answer: StackApplyStarted;
					try {
						const body = await read(io.input, args.bytes, io.signal);
						if (createHash("sha256").update(body).digest("hex") !== args.sha256)
							throw new NeoError("INVALID", "The input did not arrive intact");
						answer = await start(args, body);
					} catch (error) {
						answer = {
							failed:
								error instanceof NeoError
									? { code: error.code, message: error.message.slice(0, 500) }
									: {
											code: "INTERNAL",
											message: "The deploy could not be started",
										},
						};
					}
					io.output.write(`${JSON.stringify(answer)}\n`);
				},
			};
		},

		"job.status": async ({ id }) => await statusOf(id),

		"job.log": async ({ id, from, max }) => {
			const empty = { text: "", next: from, more: false };
			if (!paramsOf(id)) return empty;
			const running = (await statusOf(id)).state === "running";
			let fd: number;
			try {
				fd = openSync(join(dirOf(id), "log"), "r");
			} catch {
				return empty;
			}
			try {
				const piece = Buffer.alloc(Math.min(max, LOG_PIECE));
				const size = readSync(fd, piece, 0, piece.length, from);
				let end = size;
				const full = size === piece.length;
				const newline = size > 0 ? piece.lastIndexOf(10, size - 1) : -1;
				if (running || full) {
					// whole lines while it may still grow; a line longer than a piece goes cut at a character
					if (newline >= 0) end = newline + 1;
					else if (full) while (end > 0 && (piece[end - 1] ?? 0) >= 0x80) end--;
					else end = 0;
				}
				return {
					text: redact(piece.subarray(0, end).toString("utf8")).slice(
						0,
						L.LOG_BYTES,
					),
					next: from + end,
					more: full,
				};
			} finally {
				closeSync(fd);
			}
		},

		"job.cancel": async ({ id }) => {
			if (claim(id)) {
				// nothing was started: the claim stays as the word that it never will be
				writeParams(id, {
					stackId: "000000000000",
					name: "cancelled",
					action: "deploy",
				});
				writeStatus(the().jobsRoot, id, {
					state: "failed",
					message: CANCELLED,
					result: null,
				});
				return null;
			}
			const active = await the().units.active(id);
			if (!active && readStatus(the().jobsRoot, id)) return null;
			const held = heldBy(id);
			// only a job of this kind is stopped by this: the unit name alone would reach any job of this box
			if (held === "other" || (held === "unreadable" && active))
				throw new NeoError("NOT_FOUND", "There is no such job");
			if (held === "unreadable")
				// a start that was cut before its params: nothing of it runs, and this word keeps it that way
				writeStatus(the().jobsRoot, id, {
					state: "failed",
					message: CANCELLED,
					result: null,
				});
			else await the().units.cancel(id);
			dropInput(id);
			return null;
		},

		"job.list": async () => {
			await sweep();
			const ids = jobIds()
				.sort((a, b) => ageOf(a) - ageOf(b))
				.slice(0, L.JOBS);
			return await Promise.all(
				ids.map(async (id) => ({
					id,
					kind: KIND,
					state: (await statusOf(id)).state,
				})),
			);
		},

		"job.forget": async ({ id }) => {
			if (heldBy(id) === "other") return null;
			if ((await statusOf(id)).state === "running")
				throw new NeoError("CONFLICT", "The job still runs");
			rmSync(dirOf(id), { recursive: true, force: true });
			return null;
		},
	};
}

function readText(path: string): string | null {
	let fd: number;
	try {
		fd = openSync(path, "r");
	} catch {
		return null;
	}
	try {
		const buffer = Buffer.alloc(64 * 1024);
		return buffer.toString(
			"utf8",
			0,
			readSync(fd, buffer, 0, buffer.length, 0),
		);
	} finally {
		closeSync(fd);
	}
}

/** Exactly `bytes` bytes of the session's input. */
async function read(
	input: AsyncIterable<unknown>,
	bytes: number,
	signal: AbortSignal,
): Promise<Buffer> {
	const parts: Buffer[] = [];
	let got = 0;
	// not `for await`: leaving that loop early would destroy the session's input, and box 1 waits for the answer on it
	const chunks = input[Symbol.asyncIterator]();
	while (got < bytes) {
		if (signal.aborted) break;
		const next = await chunks.next();
		if (next.done) break;
		const whole = Buffer.from(next.value as Uint8Array);
		const take = whole.subarray(0, Math.min(whole.length, bytes - got));
		parts.push(take);
		got += take.length;
	}
	if (got !== bytes)
		throw new NeoError("UNAVAILABLE", "The input did not arrive whole");
	return Buffer.concat(parts);
}
