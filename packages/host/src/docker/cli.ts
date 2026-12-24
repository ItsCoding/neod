import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { NeoError } from "@neo/shared/errors";
import type { HostExec, SpawnStream } from "../ports.js";
import { dockerEnv } from "./env.js";
import {
	dockerError,
	isWallError,
	wallDeniedError,
	wallSetupError,
} from "./errors.js";
import { type ComposeWall, runsUnlimited, type WallGrant } from "./wall.js";

export { assertDockerId } from "./ids.js";

/**
 * Named timeouts (ms) of the calls neo makes; D9 keeps the long ones in jobs. The values are the Global Constraints'
 * (reads 30 s, `compose config` 60 s, container actions 120 s); 0 is no wall timeout for work that runs in a job and
 * ends with its abort signal (a pull, a build, a backup of a large volume over NFS may take hours).
 */
export const DOCKER_TIMEOUTS = {
	/** ps, inspect, ls, info: quick reads */
	read: 30_000,
	/** start, stop, restart, kill, rm, volume and network create/remove (`stop` waits up to 10 s for the process) */
	action: 120_000,
	/** `compose config` */
	config: 60_000,
	/** `system df` walks every volume */
	df: 120_000,
	/** `image prune` */
	prune: 300_000,
	/** pull, compose up/pull/build */
	long: 0,
	/** compose down, compose restart/stop/start */
	compose: 10 * 60_000,
	/** `docker run` of a one-off container (a backup can take hours; callers cancel with a signal) */
	run: 0,
} as const;

export interface CliCall {
	input?: string;
	timeoutMs?: number;
	env?: Record<string, string>;
	signal?: AbortSignal;
	/** The image the call is about, for the error text when the registry does not know it. */
	ref?: string;
	/** Compose verb: errors about the file's content are INVALID. */
	compose?: boolean;
	/** What this call may open: the program is started under that limit, where this server can limit it (wall.ts). */
	wall?: WallGrant;
}

export interface DockerCli {
	/** Stdout of a call that must succeed; a failure throws the mapped `NeoError`. */
	run(args: string[], opts?: CliCall): Promise<string>;
	/** The sentence for what of `grant.must` the limit would keep closed; null when none, or no limit is set. */
	closed(grant: WallGrant, signal?: AbortSignal): Promise<NeoError | null>;
	/** The result of the call, whatever the exit code. */
	raw(
		args: string[],
		opts?: CliCall,
	): Promise<{ code: number; stdout: string; stderr: string }>;
	/** Runs to the end and hands every line of stdout and stderr (progress and all) to `onLine`; resolves the exit code and the last output. */
	stream(
		args: string[],
		opts: {
			onLine(line: string): void;
			signal?: AbortSignal;
			env?: Record<string, string>;
			timeoutMs?: number;
			wall?: WallGrant;
			/** What a build of this call reads, asked for only after a limited one failed. */
			inputs?: () => Promise<string[]>;
		},
	): Promise<{ code: number; tail: string }>;
	/** A long-running `docker` child with stdout and stderr as streams (events, logs). */
	open(
		args: string[],
		opts?: { env?: Record<string, string>; stdin?: boolean },
	): ReturnType<SpawnStream>;
	/** The environment of a docker child: the allow-list (D2) plus `extra`; `configDir` replaces DOCKER_CONFIG. */
	env(
		extra?: Record<string, string>,
		opts?: { configDir?: string },
	): Record<string, string>;
}

/** Splits text arriving in chunks into lines (LF, CR LF and the lone CR of progress bars). */
export function lineSplitter(onLine: (line: string) => void) {
	const decoder = new StringDecoder("utf8");
	let rest = "";
	const emit = (text: string) => {
		const parts = (rest + text).split(/\r\n|\n|\r/);
		rest = parts.pop() ?? "";
		for (const part of parts) if (part.length > 0) onLine(part);
	};
	return {
		push(chunk: Buffer | string) {
			emit(typeof chunk === "string" ? chunk : decoder.write(chunk));
		},
		end() {
			emit(decoder.end());
			if (rest.length > 0) onLine(rest);
			rest = "";
		},
	};
}

const TAIL_BYTES = 16 * 1024;

function checkArgs(args: string[]): void {
	for (const arg of args)
		if (typeof arg !== "string" || arg.includes("\0"))
			throw new NeoError("INVALID", "an argument contains NUL");
}

/** A call that runs under its limit: the program that sets it, and what to remove afterwards. */
interface Limited {
	file: string;
	args: string[];
	env: Record<string, string>;
	/** Folders of the grant that did not answer and got no rule. */
	silent?: string[];
	done(): Promise<void>;
}

/** `setpriv` found no `docker` to start. */
const NO_DOCKER = /^setpriv: failed to execute docker\b/;

/** Everything said is `setpriv`'s own: it gave up before it started docker. */
const onlySetpriv = (text: string): string | null => {
	const lines = text
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0);
	const [first] = lines;
	return first !== undefined && lines.every((l) => l.startsWith("setpriv: "))
		? first
		: null;
};

const cancelled = (): NeoError =>
	new NeoError("UNAVAILABLE", "docker was cancelled");

/** `work`, given up when the call is cancelled: what is looked at before a program is started heeds the cancel too. */
function unlessCancelled<T>(
	work: Promise<T>,
	signal: AbortSignal | undefined,
): Promise<T> {
	if (!signal) return work;
	return new Promise((done, failed) => {
		const stop = () => failed(cancelled());
		if (signal.aborted) stop();
		else signal.addEventListener("abort", stop, { once: true });
		work
			.then(done, failed)
			.finally(() => signal.removeEventListener("abort", stop));
	});
}

/** The words of a call that could not be run or did not end name docker, also when `setpriv` started it. */
function asDocker(error: unknown): unknown {
	if (!(error instanceof NeoError) || isWallError(error)) return error;
	if (error.message === "setpriv is not installed")
		return wallSetupError(error.message);
	return new NeoError(
		error.code,
		error.message.replace(/\bsetpriv\b/, "docker"),
	);
}

export function createDockerCli(
	exec: HostExec,
	spawn: SpawnStream,
	opts: {
		dockerConfigDir?: string;
		home?: string;
		/** Without one, no call is limited, whatever it says it may open. */
		wall?: ComposeWall;
		/** Where the temporary folder of a build is made (default the OS temp dir). */
		tmpDir?: string;
	} = {},
): DockerCli {
	const envOf = (
		extra?: Record<string, string>,
		o?: { configDir?: string },
	): Record<string, string> =>
		dockerEnv(extra ?? {}, {
			configDir: o?.configDir ?? opts.dockerConfigDir,
			home: opts.home,
		});

	/**
	 * The call under its limit; null when it runs as it is (this server cannot limit it, or the owner switched it off). A limit
	 * that this server can set but not for this call ends the call: never a second try without it.
	 */
	const limit = async (
		wall: ComposeWall,
		args: string[],
		env: Record<string, string>,
		grant: WallGrant,
		signal: AbortSignal | undefined,
	): Promise<Limited | null> => {
		let tmp: string | null = null;
		// (a builder that is still writing after a cancel must not replace the result of the call with its own error)
		const done = async () => {
			if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => {});
		};
		try {
			const state = await unlessCancelled(wall.state(), signal);
			if (!state.on) {
				if (runsUnlimited(state.why)) return null;
				throw wallSetupError(state.detail ?? state.why);
			}
			const own = { ...env };
			if (grant.temp) {
				tmp = await mkdtemp(join(opts.tmpDir ?? tmpdir(), "neo-docker-"));
				own.TMPDIR = tmp;
			}
			const command = await unlessCancelled(
				wall.command(args, own, grant),
				signal,
			);
			return { ...command, env: own, done };
		} catch (error) {
			await done();
			if (signal?.aborted) throw cancelled();
			throw isWallError(error)
				? error
				: wallSetupError(
						error instanceof Error ? error.message : String(error),
					);
		}
	};

	/** Throws when a limited call failed because of its limit, or because `setpriv` never got to docker. */
	const judge = async (
		call: Limited,
		grant: WallGrant,
		code: number,
		said: string,
		inputs?: () => Promise<string[]>,
	): Promise<void> => {
		if (code === 0) return;
		const gaveUp = code === 127 || code === 1 ? onlySetpriv(said) : null;
		if (gaveUp !== null) {
			if (NO_DOCKER.test(gaveUp))
				throw new NeoError("UNAVAILABLE", "docker is not installed");
			throw wallSetupError(gaveUp);
		}
		const built =
			inputs &&
			/failed to solve|failed to read dockerfile|unable to prepare context/.test(
				said,
			);
		const found = await (opts.wall as ComposeWall).denied(
			said,
			call.env,
			grant,
			built ? await inputs().catch(() => []) : [],
		);
		if (found) throw wallDeniedError(found, grant.build);
	};

	const raw: DockerCli["raw"] = async (args, call = {}) => {
		checkArgs(args);
		const options = {
			...(call.input !== undefined ? { input: call.input } : {}),
			timeoutMs: call.timeoutMs ?? DOCKER_TIMEOUTS.read,
			env: call.env ?? envOf(),
			...(call.signal ? { signal: call.signal } : {}),
		};
		const limited =
			call.wall && opts.wall
				? await limit(opts.wall, args, options.env, call.wall, call.signal)
				: null;
		if (!limited || !call.wall) return exec("docker", args, options);
		try {
			const result = await exec(limited.file, limited.args, {
				...options,
				env: limited.env,
			}).catch((error) => {
				throw asDocker(error);
			});
			await judge(
				limited,
				call.wall,
				result.code,
				result.stderr || result.stdout,
			);
			return result;
		} finally {
			await limited.done();
		}
	};

	return {
		env: envOf,
		raw,
		async closed(grant, signal) {
			const wall = opts.wall;
			if (!wall || !grant.must?.length) return null;
			const state = await unlessCancelled(wall.state(), signal);
			if (!state.on) return null;
			const found = await unlessCancelled(
				wall.denied(
					"",
					envOf(),
					{ ...grant, build: "stack" },
					// what a build needs, judged as the limit itself judges it
					grant.must,
				),
				signal,
			);
			return found ? wallDeniedError(found, "stack") : null;
		},
		async run(args, call = {}) {
			const r = await raw(args, call);
			if (r.code !== 0)
				throw dockerError(r.stderr.trim() || r.stdout, {
					...(call.compose ? { compose: true } : {}),
					...(call.ref ? { ref: call.ref } : {}),
				});
			return r.stdout;
		},
		open(args, call = {}) {
			checkArgs(args);
			return spawn("docker", args, {
				env: call.env ?? envOf(),
				stderr: true,
				...(call.stdin ? { stdin: true } : {}),
			});
		},
		stream(args, call) {
			checkArgs(args);
			const env = call.env ?? envOf();
			const grant = call.wall;
			const wall = opts.wall;
			if (!grant || !wall) return follow("docker", args, env, call);
			return limit(wall, args, env, grant, call.signal).then(
				async (limited) => {
					if (!limited) return follow("docker", args, env, call);
					for (const path of limited.silent ?? [])
						call.onLine(
							`${path} did not answer within ${grant.must ? 30 : 5} seconds: Compose is started without it`,
						);
					try {
						const result = await follow(
							limited.file,
							limited.args,
							limited.env,
							call,
						);
						await judge(limited, grant, result.code, result.tail, call.inputs);
						return result;
					} finally {
						await limited.done();
					}
				},
			);
		},
	};

	/** `stream` of a program: every line to `onLine`, ended by its exit, the timeout or the signal. */
	function follow(
		file: string,
		args: string[],
		env: Record<string, string>,
		call: Parameters<DockerCli["stream"]>[1],
	): Promise<{ code: number; tail: string }> {
		return new Promise((resolve, reject) => {
			const child = spawn(file, args, { env, stderr: true });
			let tail = "";
			const keep = (line: string) => {
				tail = `${tail}${line}\n`;
				if (tail.length > TAIL_BYTES) tail = tail.slice(-TAIL_BYTES);
				call.onLine(line);
			};
			const outSplit = lineSplitter(keep);
			const errSplit = lineSplitter(keep);
			const ended: Promise<void>[] = [];
			const follow = (
				stream: NodeJS.ReadableStream | undefined,
				split: ReturnType<typeof lineSplitter>,
			) => {
				if (!stream) return;
				ended.push(
					new Promise((done) => {
						stream.on("data", (chunk) => split.push(chunk));
						stream.on("end", () => {
							split.end();
							done();
						});
						stream.on("error", () => done());
						stream.on("close", () => done());
					}),
				);
			};
			follow(child.stdout, outSplit);
			follow(child.stderr, errSplit);
			let why: "timeout" | "abort" | null = null;
			const wall = call.timeoutMs ?? DOCKER_TIMEOUTS.long;
			const timer =
				wall > 0
					? setTimeout(() => {
							why = "timeout";
							child.kill();
						}, wall)
					: undefined;
			const onAbort = () => {
				why = "abort";
				child.kill();
			};
			if (call.signal?.aborted) onAbort();
			else call.signal?.addEventListener("abort", onAbort, { once: true });
			child.onExit((code) => {
				clearTimeout(timer);
				call.signal?.removeEventListener("abort", onAbort);
				// the pipes may still hold the last lines; bounded wait for them
				const grace = new Promise<void>((done) => setTimeout(done, 1000));
				void Promise.race([Promise.all(ended).then(() => {}), grace]).then(
					() => {
						if (why === "timeout")
							return reject(
								new NeoError("UNAVAILABLE", "docker did not finish in time"),
							);
						if (why === "abort") return reject(cancelled());
						if (code === null)
							return reject(
								new NeoError(
									"UNAVAILABLE",
									"could not run docker (is it installed?)",
								),
							);
						resolve({ code, tail });
					},
				);
			});
		});
	}
}
