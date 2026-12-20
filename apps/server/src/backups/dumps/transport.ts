import type { Readable, Writable } from "node:stream";
import type { DockerDriver } from "@neo/host";

/**
 * How a command is run next to a database (B5). The local transport runs it in a container of this host through `docker exec`;
 * the SSH transport of B6 runs the same argv on another server. Both hand a stream in and out, so a dump never has to fit in memory,
 * and both return only the exit code and the tail of standard error: anything the command needs to stay secret it reads itself
 * (see `scripts.ts`), so there is nothing to carry here.
 */
export interface DumpExecOptions {
	/** Piped to the command's standard input. */
	stdin?: Readable;
	/** Receives the command's standard output (not ended by the transport). */
	stdout?: Writable;
	/** Ends the call. */
	signal: AbortSignal;
	/** The last this many bytes of standard error are returned (default 8 KiB). */
	stderrMaxBytes?: number;
}

export interface DumpTransport {
	/** `code` is null when the call was ended by the signal. A transport that cannot reach the container throws. */
	exec(
		container: string,
		argv: string[],
		options: DumpExecOptions,
	): Promise<{ code: number | null; stderr: string }>;
}

/** The transport of this host: `docker exec` in a running container. */
export function localDumpTransport(
	docker: Pick<DockerDriver, "execStream">,
): DumpTransport {
	return {
		exec: (container, argv, options) =>
			docker.execStream({
				container,
				argv,
				...(options.stdin ? { stdin: options.stdin } : {}),
				...(options.stdout ? { stdout: options.stdout } : {}),
				signal: options.signal,
				...(options.stderrMaxBytes !== undefined
					? { stderrMaxBytes: options.stderrMaxBytes }
					: {}),
			}),
	};
}
