import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DockerDriver } from "@neo/host";
import { NeoError } from "@neo/shared";
import {
	RETRY_LOCK,
	type ResticSetup,
	resticLabels,
} from "../docker/restic.js";

// `restic dump` in the pinned container with its stdout as DATA: the bytes of a file or an archive go to a client, so they are not
// split into lines and the reader can pause the container (a slow download). The repository is mounted read-only. The password goes
// into a 0600 env file in a private folder that is removed when the container is gone, as for every restic run of neo.
// With `opts.write` the same container writes to the repository (a backup whose data comes in on `stdin`), and with `opts.stdin`
// the caller feeds it: ending `stdin` is the container's end of input.

const PASSWORD = /^[A-Za-z0-9_-]{32,128}$/;
const STDERR_KEEP = 4096;

export type StreamSetup = Omit<ResticSetup, "docker"> & {
	docker: Pick<DockerDriver, "runOnceStream">;
};

export interface ResticStreamOptions {
	/** The repository is mounted read-write and restic takes its lock (waiting for it like a backup does), instead of `--no-lock`. */
	write?: boolean;
	/** The container's standard input is a pipe: `ResticStream.stdin`. */
	stdin?: boolean;
	/**
	 * restic is started through `sh`, which keeps the container's standard input open as file descriptor 3 for the command that
	 * `--stdin-from-command` runs (that command gets no standard input of its own).
	 */
	stdinOnFd3?: boolean;
}

/** `exec 3<&0` first: the descriptor is inherited by restic and by what restic starts. */
export const STDIN_ON_FD3 = 'exec 3<&0; exec restic "$@"';

export interface ResticStream {
	/** The container's stdout. Reading it to the end (or `kill()`) lets the container go. */
	stdout: AsyncIterable<Buffer>;
	/** With `opts.stdin`: the container's standard input. */
	stdin?: NodeJS.WritableStream;
	/** Resolves when the container has ended: its exit code (null: killed) and the end of what it said on stderr. */
	done: Promise<{ code: number | null; stderr: string }>;
	/** Stops the container and removes it. Safe to call more than once and after the end. */
	kill(): void;
}

async function* buffers(source: AsyncIterable<Buffer | string>) {
	for await (const chunk of source)
		yield typeof chunk === "string" ? Buffer.from(chunk) : chunk;
}

/** Starts `restic <args>` against the repository and returns at once. Never throws for restic's own failure: look at `done`. */
export async function resticStream(
	setup: StreamSetup,
	args: string[],
	signal?: AbortSignal,
	opts: ResticStreamOptions = {},
): Promise<ResticStream> {
	if (!PASSWORD.test(setup.password))
		throw new NeoError("INTERNAL", "the repository password has a wrong form");
	await mkdir(setup.cacheDir, { recursive: true, mode: 0o700 });
	const dir = await mkdtemp(join(setup.scratchDir, "restic-"));
	const cleanup = () =>
		rm(dir, { recursive: true, force: true }).catch(() => {});
	let child: ReturnType<StreamSetup["docker"]["runOnceStream"]>;
	try {
		await chmod(dir, 0o700);
		const envFile = join(dir, "restic.env");
		await writeFile(envFile, `RESTIC_PASSWORD=${setup.password}\n`, {
			mode: 0o600,
		});
		await chmod(envFile, 0o600);
		child = setup.docker.runOnceStream({
			image: setup.image,
			mounts: [
				{
					source: setup.repoDir,
					target: "/repo",
					readOnly: !opts.write,
					type: "bind",
				},
				{
					source: setup.cacheDir,
					target: "/cache",
					readOnly: false,
					type: "bind",
				},
			],
			envFile,
			network: "none",
			labels: resticLabels(setup.jobId),
			name: `neo-restic-${randomBytes(6).toString("hex")}`,
			...(opts.stdin ? { stdin: true } : {}),
			...(opts.stdinOnFd3 ? { entrypoint: "sh" } : {}),
			args: [
				...(opts.stdinOnFd3 ? ["-c", STDIN_ON_FD3, "restic"] : []),
				"--repo",
				"/repo",
				"--cache-dir",
				"/cache",
				// restic takes a lock even to read; on a read-only mount that fails and restic retries for ever. A writer takes the
				// shared lock like any backup and waits for an exclusive one (a prune) as a backup of neo does.
				...(opts.write
					? ["--retry-lock", RETRY_LOCK.backup ?? "5m"]
					: ["--no-lock"]),
				...args,
			],
		});
	} catch (error) {
		await cleanup();
		throw error;
	}
	let stderr = "";
	const err = child.stderr;
	if (err) {
		err.on("data", (chunk: Buffer | string) => {
			stderr = (stderr + String(chunk)).slice(-STDERR_KEEP);
		});
		err.on("error", () => {});
	}
	let ended = false;
	const done = new Promise<{ code: number | null; stderr: string }>(
		(resolve) => {
			child.onExit((code) => {
				ended = true;
				// the last bytes of stderr arrive a moment after the exit
				setTimeout(() => {
					void cleanup().then(() => resolve({ code, stderr }));
				}, 10);
			});
		},
	);
	const kill = () => {
		if (ended) return;
		child.kill();
	};
	signal?.addEventListener("abort", kill, { once: true });
	void done.then(() => signal?.removeEventListener("abort", kill));
	// a request that was closed while the container was being set up has fired its event already
	if (signal?.aborted) kill();
	// the pipe may break when the container ends early: that shows in `done`, not as an unhandled error
	child.stdin?.on("error", () => {});
	return {
		stdout: buffers(child.stdout),
		...(opts.stdin && child.stdin ? { stdin: child.stdin } : {}),
		done,
		kill,
	};
}
