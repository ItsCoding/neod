import type {
	ContainerRecord,
	ContainerShellOptions,
	DockerDriver,
} from "@neo/host";
import { chunkOf, writePty } from "@neo/host/agent-streams";
import {
	dataFrames,
	decodeResize,
	exitFrame,
	FrameDecoder,
} from "@neo/host/box/frames";
import type { DOCKER_OPS } from "@neo/shared";
import { BOX_DOCKER_LIMITS } from "@neo/shared/box-docker";
import { NeoError } from "@neo/shared/errors";
import type { AgentHandlers, StreamIo } from "./session.js";

// The two `docker.*` operations of the agent that are a byte stream: the logs of containers and a shell in one. Each runs in a
// process of its own for as long as somebody looks, so this file and what it imports stay light (`./main.ts` loads nothing
// else for them; `@neo/shared` and `@neo/host` only by their subpaths, types aside).

const L = BOX_DOCKER_LIMITS;

/** Waiting for box 1 to take bytes: above this a log line is counted and left out. */
const LOG_BACKLOG_BYTES = 16 * 1024 * 1024;

const cut = (text: string, max: number): string =>
	text.length > max ? text.slice(0, max) : text;

export interface DockerStreamDeps {
	/** The box's Docker. Without it (a box without Docker by choice) both operations say so. */
	docker?: Pick<DockerDriver, "container" | "logs">;
	/** `docker exec -it` of a container under a pseudo-terminal. */
	shell?: ContainerShellOptions["spawnShell"];
}

export function createDockerDriverLookup<
	D extends Pick<DockerDriver, "container">,
>(docker: D | undefined, here: () => boolean = () => true) {
	const driver = (): D => {
		if (!docker || !here())
			throw new NeoError("UNAVAILABLE", "Docker is not set up on this box");
		return docker;
	};
	/** The container with exactly this id, asked of Docker now. */
	const exact = async (id: string): Promise<ContainerRecord> => {
		const found = await driver().container(id);
		if (!found || found.id !== id)
			throw new NeoError("NOT_FOUND", "There is no such container");
		return found;
	};
	return { driver, exact };
}

export function createDockerStreamHandlers(
	deps: DockerStreamDeps,
): Pick<AgentHandlers<typeof DOCKER_OPS>, "docker.logs" | "docker.shell"> {
	const { driver, exact } = createDockerDriverLookup(deps.docker);
	return {
		"docker.logs": async ({ ids, tail, since, follow }) => {
			// Docker names a line by what it was asked with; a driver may use the container's name
			const asked = new Map<string, string>();
			for (const id of ids) {
				const c = await exact(id);
				asked.set(id, id);
				asked.set(c.name, id);
			}
			const docker = driver();
			return {
				result: null,
				run: (io: StreamIo) =>
					sendLogs(docker, io, ids, asked, { tail, since, follow }),
			};
		},

		"docker.shell": async ({ id, cols, rows }) => {
			const c = await exact(id);
			if (c.state !== "running")
				throw new NeoError("CONFLICT", "The container is not running");
			const spawn = deps.shell;
			if (!spawn)
				throw new NeoError(
					"UNAVAILABLE",
					"Shells are not available on this box",
				);
			return {
				result: null,
				run: (io: StreamIo) => runShell(spawn(id, { cols, rows }), io),
			};
		},
	};
}

/** The lines of `ids` as JSON lines until the logs end or box 1 goes away; a flood is counted instead of sent. */
function sendLogs(
	docker: Pick<DockerDriver, "logs">,
	io: StreamIo,
	ids: string[],
	asked: ReadonlyMap<string, string>,
	opts: { tail: number; since?: number; follow: boolean },
): Promise<void> {
	return new Promise<void>((resolve) => {
		const started = Date.now();
		let second = 0;
		let live = 0;
		let dropped = 0;
		let droppedOf = ids[0] as string;
		let over = false;
		const write = (record: unknown): void => {
			io.output.write(`${JSON.stringify(record)}\n`);
		};
		const tellDropped = (): void => {
			if (dropped === 0) return;
			write({
				id: droppedOf,
				stream: "stdout",
				at: Date.now(),
				text: `… ${dropped} lines left out`,
			});
			dropped = 0;
		};
		const handle = docker.logs(ids, opts, (line) => {
			const id = asked.get(line.container);
			if (!id || over) return;
			const now = Math.floor(Date.now() / 1000);
			if (now !== second) {
				tellDropped();
				second = now;
				live = 0;
			}
			// the history that was asked for is bounded by `tail`; only what is printed while it runs is rate limited
			if (
				io.output.writableLength > LOG_BACKLOG_BYTES ||
				(line.at > started && live++ >= L.LOG_LINES_PER_SEC)
			) {
				dropped++;
				droppedOf = id;
				return;
			}
			write({
				id,
				stream: line.stream,
				at: Math.floor(line.at),
				text: cut(line.text, L.LOG_LINE_CHARS),
			});
		});
		const ticker = setInterval(tellDropped, 1000);
		const finish = (complete: boolean): void => {
			if (over) return;
			over = true;
			clearInterval(ticker);
			if (complete) {
				tellDropped();
				write({ end: true });
			}
			handle.stop();
			resolve();
		};
		const gone = () => finish(false);
		handle.done.then(() => finish(true), gone);
		io.input.once("end", gone);
		io.input.once("close", gone);
		io.input.on("error", gone);
		io.input.resume();
		io.signal.addEventListener("abort", gone, { once: true });
	});
}

/** A shell under a pty, in frames: data both ways, the size from box 1, the exit code to box 1. It ends with the stream. */
function runShell(
	pty: ReturnType<ContainerShellOptions["spawnShell"]>,
	io: StreamIo,
): Promise<void> {
	return new Promise<void>((resolve) => {
		let over = false;
		const finish = (): void => {
			if (over) return;
			over = true;
			try {
				pty.kill();
			} catch {
				// it is gone already
			}
			resolve();
		};
		const frames = new FrameDecoder();
		pty.onData((data) => {
			if (over) return;
			for (const frame of dataFrames(chunkOf(data)))
				if (!io.output.write(frame)) {
					pty.pause();
					io.output.once("drain", () => pty.resume());
				}
		});
		pty.onExit(({ exitCode }) => {
			if (over) return;
			over = true;
			io.output.write(exitFrame(exitCode));
			resolve();
		});
		io.input.on("data", (chunk: Buffer) => {
			if (over) return;
			try {
				for (const frame of frames.push(chunk)) {
					if (frame.type === "data") writePty(pty, frame.data);
					else if (frame.type === "resize") {
						const size = decodeResize(frame.data);
						if (!size) return finish();
						pty.resize(size.cols, size.rows);
					} else return finish();
				}
			} catch {
				finish();
			}
		});
		io.input.once("end", finish);
		io.input.once("close", finish);
		io.input.on("error", finish);
		io.signal.addEventListener("abort", finish, { once: true });
	});
}
