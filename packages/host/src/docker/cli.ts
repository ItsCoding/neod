import { StringDecoder } from "node:string_decoder";
import { NeoError } from "@neo/shared/errors";
import type { HostExec, SpawnStream } from "../ports.js";
import { dockerEnv } from "./env.js";
import { dockerError } from "./errors.js";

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
}

export interface DockerCli {
	/** Stdout of a call that must succeed; a failure throws the mapped `NeoError`. */
	run(args: string[], opts?: CliCall): Promise<string>;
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

export function createDockerCli(
	exec: HostExec,
	spawn: SpawnStream,
	opts: { dockerConfigDir?: string; home?: string } = {},
): DockerCli {
	const envOf = (
		extra?: Record<string, string>,
		o?: { configDir?: string },
	): Record<string, string> =>
		dockerEnv(extra ?? {}, {
			configDir: o?.configDir ?? opts.dockerConfigDir,
			home: opts.home,
		});

	const raw: DockerCli["raw"] = async (args, call = {}) => {
		checkArgs(args);
		return exec("docker", args, {
			...(call.input !== undefined ? { input: call.input } : {}),
			timeoutMs: call.timeoutMs ?? DOCKER_TIMEOUTS.read,
			env: call.env ?? envOf(),
			...(call.signal ? { signal: call.signal } : {}),
		});
	};

	return {
		env: envOf,
		raw,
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
			return new Promise((resolve, reject) => {
				const child = spawn("docker", args, {
					env: call.env ?? envOf(),
					stderr: true,
				});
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
							if (why === "abort")
								return reject(
									new NeoError("UNAVAILABLE", "docker was cancelled"),
								);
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
		},
	};
}
