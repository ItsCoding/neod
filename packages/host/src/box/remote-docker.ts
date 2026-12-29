import type { Duplex } from "node:stream";
import {
	AGENT_MAX_LINE_BYTES,
	BOX_DOCKER_LIMITS,
	BOX_MAX_TIME,
	type BoxId,
	ContainerStatsWire,
	ContainerWire,
	DOCKER_EVENT_TOPIC,
	DockerEventWire,
	DockerLogWire,
	fitRow,
	ImageWire,
	isDockerImageRef,
	isLocalImageRef,
	LeftOutRow,
	NeoError,
	NetworkWire,
	parseWireLine,
	shownRows,
	VolumeWire,
} from "@neo/shared";
import {
	assertDockerId,
	assertDockerName,
	assertImageId,
} from "../docker/ids.js";
import { cutLongLine, type LogLineOut } from "../docker/logs.js";
import type {
	ContainerRecord,
	DockerDriver,
	DockerEvent,
	ShellPty,
} from "../ports.js";
import type { DockerLists } from "./boxed-docker.js";
import type { BoxConnection } from "./connection.js";
import { dataFrames, FrameDecoder, resizeFrame } from "./frames.js";
import { LineError, LineReader } from "./lines.js";
import { type BoxStacks, createBoxStacks } from "./remote-stacks.js";

// Box 1's Docker driver for a second box: what the agent offers (`docker.*` in @neo/shared/box-docker) as a `DockerDriver`, so
// that the lists, the log view and the tools use it like box 1's own. What the agent does not offer (compose, builds, one-off
// containers, new volumes and networks) says so. Nothing the box answers is trusted: the connection checks every answer against
// its schema, an answer must be about what was asked, the stack of a container is never taken from the box, its log lines go
// through box 1's redactor, and a flood of its events becomes one "read again". When the box is away every call fails at once.

const L = BOX_DOCKER_LIMITS;
const PROJECT_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
/** Events a second that are passed on; more of them make one `resync`. */
const EVENTS_PER_SEC = 200;

export interface RemoteDockerOptions {
	connection: BoxConnection;
	/** The box's id. */
	box: BoxId;
	/** What the owner calls the box. */
	name: string;
	/** Box 1's redactor: every log line of the box goes through it. */
	redact?: (text: string) => string;
	/** Box 1's log: rows of the box that could not be read. */
	log?: (message: string) => void;
	/** How long the box gets to answer that its logs follow (default 10 s). */
	answerMs?: number;
}

export type RemoteDockerDriver = DockerDriver & {
	readonly box: BoxId;
	/** The stacks of the box: their applies and the jobs that run them. */
	readonly stacks: BoxStacks;
	/** A shell in a container of the box, under a pty that the agent opens there. */
	shell(id: string, size: { cols: number; rows: number }): Promise<ShellPty>;
	/** How many rows of each list, as it was last read, are not in it (unreadable, or cut by the box). */
	leftOut(): Partial<Record<keyof DockerLists, number>>;
};

/** How long a box gets to answer a log stream: a new ssh connection, a new agent and two `docker inspect` on a small box. */
const ANSWER_MS = 10_000;

export function createRemoteDocker(o: RemoteDockerOptions): RemoteDockerDriver {
	const conn = o.connection;
	const name = o.name;
	const clean = o.redact ?? ((text: string) => text);

	const lacking = (what: string) =>
		new NeoError("UNAVAILABLE", `${what} on ${name} comes in a later version.`);
	const lost = () =>
		new NeoError("UNAVAILABLE", `The connection to ${name} was lost.`);
	const strange = () =>
		new NeoError("INTERNAL", `${name} sent an answer neod does not understand`);
	const gone = () => new NeoError("NOT_FOUND", "There is no such container");

	/** The rows of one of the box's lists that can be read; how many cannot is said once. */
	const shown = shownRows((what, leftOut) =>
		o.log?.(
			`${leftOut} of the ${what} of ${name} could not be read and are left out`,
		),
	);

	// Every log stream and shell is an agent process of its own on the box, so their number there is held here
	let streaming = 0;
	const openStream: BoxConnection["stream"] = async (op, args, opts) => {
		if (streaming >= L.STREAMS)
			throw new NeoError(
				"CONFLICT",
				`Too many logs and shells are open on ${name} (at most ${L.STREAMS}). Close a log view or a terminal shell there and try again.`,
			);
		streaming++;
		let held = true;
		const free = (): void => {
			if (held) streaming--;
			held = false;
		};
		try {
			const stream = await conn.stream(op, args, opts);
			stream.once("close", free).once("end", free).once("error", free);
			if (stream.destroyed) free();
			return stream;
		} catch (error) {
			free();
			throw error;
		}
	};

	const missing: Partial<Record<keyof DockerLists, number>> = {};
	/** `shown`, counting what the list lacks: the rows that cannot be read, and those the box says it cut. */
	const listed = <T>(
		what: keyof DockerLists,
		schema: Parameters<typeof shown<T>>[1],
		rows: readonly unknown[],
	): T[] => {
		let cut = 0;
		const real = rows.filter((row) => {
			const last = LeftOutRow.safeParse(row);
			if (last.success) cut = last.data.leftOut;
			return !last.success;
		});
		const fit = shown(what, schema, real);
		const count = cut + real.length - fit.length;
		if (count > 0) missing[what] = count;
		else delete missing[what];
		return fit;
	};

	/** The stack of a container is box 1's to say (never the box's). */
	const record = (c: ContainerWire): ContainerRecord => ({ ...c, stack: null });

	const listContainers = async (filter?: {
		project?: string;
		all?: boolean;
	}): Promise<ContainerRecord[]> => {
		if (filter?.project !== undefined && !PROJECT_NAME.test(filter.project))
			throw new NeoError("INVALID", "not a valid project name");
		const rows = await conn.request("docker.containers", {
			...(filter?.project ? { project: filter.project } : {}),
			...(filter?.all ? { all: true } : {}),
		});
		return listed("containers", ContainerWire, rows).map(record);
	};

	/** The whole ids of what was asked (12 to 64 hex digits each); null for one the box does not have. */
	const fullIds = async (ids: string[]): Promise<(string | null)[]> => {
		if (ids.every((id) => id.length === 64)) return ids;
		const all = await listContainers({ all: true });
		return ids.map((id) => {
			if (id.length === 64) return id;
			const found = all.filter((c) => c.id.startsWith(id));
			if (found.length > 1)
				throw new NeoError("INVALID", "That id fits more than one container");
			return found[0]?.id ?? null;
		});
	};
	const fullId = async (id: string): Promise<string> => {
		const [full] = await fullIds([id]);
		if (!full) throw gone();
		return full;
	};

	// ---- events: one subscription to the connection for all listeners ----
	const listeners = new Set<(e: DockerEvent) => void>();
	let offEvent: (() => void) | null = null;
	let offState: (() => void) | null = null;
	const emit = (event: DockerEvent): void => {
		for (const listener of [...listeners]) {
			try {
				listener(event);
			} catch {
				// a broken listener must not stop the others
			}
		}
	};
	let second = 0;
	let passed = 0;
	let catchUp: ReturnType<typeof setTimeout> | undefined;
	const onBoxEvent = (data: unknown): void => {
		const parsed = DockerEventWire.safeParse(data);
		if (!parsed.success) return;
		const now = Math.floor(Date.now() / 1000);
		if (now !== second) {
			second = now;
			passed = 0;
		}
		if (passed++ < EVENTS_PER_SEC) {
			emit(parsed.data);
			return;
		}
		catchUp ??= setTimeout(() => {
			catchUp = undefined;
			emit({ type: "resync" });
		}, 1000);
		catchUp.unref?.();
	};

	/**
	 * Every line costs processor time here (schema, redactor, ring) and the cap on the box is the box's own, so box 1 has one
	 * too, far above it: the asked history, then a minute of lines at the agent's rate at once (a link that stalled catches up),
	 * refilled at twice that rate.
	 */
	const lineBudget = (history: number): (() => boolean) => {
		const rate = 2 * L.LOG_LINES_PER_SEC;
		const most = history + 60 * L.LOG_LINES_PER_SEC;
		let left = most;
		let at = Date.now();
		return () => {
			const now = Date.now();
			left = Math.min(most, left + ((now - at) * rate) / 1000);
			at = now;
			return --left >= 0;
		};
	};

	/** Follows the log stream of up to 50 containers until its end line. */
	const readLogStream = async (
		stream: Duplex,
		asked: ReadonlyMap<string, string>,
		onLine: (line: LogLineOut) => void,
		stopped: () => boolean,
		history: number,
	): Promise<void> => {
		const affordable = lineBudget(history);
		const reader = new LineReader(stream, AGENT_MAX_LINE_BYTES);
		for (;;) {
			let line: string | null;
			try {
				line = await reader.readLine();
			} catch (error) {
				throw error instanceof LineError ? strange() : lost();
			}
			if (stopped()) return;
			if (line === null) throw lost();
			const parsed = parseWireLine(line, DockerLogWire);
			if (!parsed.ok) throw strange();
			const got = parsed.value;
			if ("end" in got) return;
			const container = asked.get(got.id);
			if (!container) throw strange();
			if (!affordable())
				throw new NeoError(
					"UNAVAILABLE",
					`${name} sends log lines far faster than it may, so its logs were closed`,
				);
			onLine({
				container,
				stream: got.stream,
				// a time no date holds would break what shows it
				at: got.at >= 0 && got.at <= BOX_MAX_TIME ? got.at : Date.now(),
				text: cutLongLine(clean(got.text)),
			});
		}
	};

	const logs: DockerDriver["logs"] = (ids, opts, onLine) => {
		for (const id of ids) assertDockerId(id);
		const streams = new Set<Duplex>();
		const given = new AbortController();
		let stopped = false;
		let answered: () => void = () => {};
		let unanswered: (error: unknown) => void = () => {};
		const started = new Promise<void>((resolve, reject) => {
			answered = resolve;
			unanswered = reject;
		});
		// not every caller asks when the box answered
		started.catch(() => {});

		/** Opens the streams of the containers: the box has answered once this is done. */
		const open = async (): Promise<
			{ stream: Duplex; asked: Map<string, string>; history: number }[]
		> => {
			const full = await fullIds(ids);
			const asked = new Map<string, string>();
			full.forEach((id, index) => {
				if (!id) throw gone();
				asked.set(id, ids[index] as string);
			});
			const all = [...asked.keys()];
			const chunks: string[][] = [];
			for (let at = 0; at < all.length; at += L.LOG_IDS)
				chunks.push(all.slice(at, at + L.LOG_IDS));
			return await Promise.all(
				chunks.map(async (chunk) => {
					const stream = await openStream(
						"docker.logs",
						{
							ids: chunk,
							tail: Math.min(L.LOG_TAIL, Math.max(0, opts.tail)),
							...(opts.since === undefined
								? {}
								: { since: Math.max(0, Math.floor(opts.since)) }),
							follow: opts.follow,
						},
						{ signal: given.signal },
					);
					streams.add(stream);
					if (stopped) stream.destroy();
					const tail = Math.min(L.LOG_TAIL, Math.max(0, opts.tail));
					return { stream, asked, history: tail * chunk.length };
				}),
			);
		};
		const run = async (): Promise<void> => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const late = new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() =>
						reject(
							new NeoError("UNAVAILABLE", `${name} did not answer in time`),
						),
					o.answerMs ?? ANSWER_MS,
				);
				timer.unref?.();
			});
			const opened = await Promise.race([open(), late]).finally(() =>
				clearTimeout(timer),
			);
			if (stopped) return;
			answered();
			await Promise.all(
				opened.map(async ({ stream, asked, history }) => {
					try {
						await readLogStream(stream, asked, onLine, () => stopped, history);
					} finally {
						stream.destroy();
						streams.delete(stream);
					}
				}),
			);
		};
		const stop = (): void => {
			stopped = true;
			given.abort();
			for (const stream of streams) stream.destroy();
		};
		const done = run().then(
			// a caller that stopped before the box answered
			() => answered(),
			(error: unknown) => {
				if (stopped) return answered();
				unanswered(error);
				stop();
				throw error;
			},
		);
		// a caller that only stops the logs does not wait for `done`
		done.catch(() => {});
		return { stop, done, started };
	};

	const shell = async (
		id: string,
		size: { cols: number; rows: number },
	): Promise<ShellPty> => {
		assertDockerId(id);
		const stream = await openStream("docker.shell", {
			id: await fullId(id),
			cols: size.cols,
			rows: size.rows,
		});
		return ptyOver(stream, `\r\nThe connection to ${name} was lost.\r\n`);
	};

	const refuse = (what: string) => async (): Promise<never> => {
		throw lacking(what);
	};

	return {
		box: o.box,
		stacks: createBoxStacks({ connection: conn, box: o.box, name }),
		shell,
		leftOut: () => ({ ...missing }),

		info: () => conn.request("docker.info", {}),
		containers: listContainers,
		async container(id) {
			assertDockerId(id);
			const [full] = await fullIds([id]);
			if (!full) return null;
			const answer = await conn.request("docker.container", { id: full });
			if (answer === null) return null;
			const found = fitRow(ContainerWire, answer);
			if (found?.id !== full) throw strange();
			return record(found);
		},
		async containerAction(id, action) {
			// only the move of an app's data asks for it, and that is this server's own
			if (action === "discard") return refuse("Removing containers")();
			assertDockerId(id);
			await conn.request("docker.container.action", {
				id: await fullId(id),
				action,
			});
		},
		async stats() {
			const rows = await conn.request("docker.stats", {});
			return shown("statistics", ContainerStatsWire, rows);
		},
		async images() {
			const rows = await conn.request("docker.images", {});
			return listed("images", ImageWire, rows);
		},
		async pullImage(ref, opts) {
			if (!isDockerImageRef(ref))
				throw new NeoError("INVALID", "not a valid image reference");
			if (isLocalImageRef(ref))
				throw new NeoError("INVALID", "local images are built, not pulled");
			return await conn.call(
				"docker.image.pull",
				{
					ref,
					...(opts.auth
						? {
								auth: {
									host: opts.auth.host,
									username: opts.auth.username,
									password: opts.auth.password,
								},
							}
						: {}),
				},
				{
					signal: opts.signal,
					onProgress: (progress) =>
						opts.onLine?.(clean((progress as { line: string }).line)),
				},
			);
		},
		async removeImage(id) {
			assertImageId(id);
			await conn.request("docker.image.remove", { id });
		},
		// `keep` names images of box 1 (its workers): they mean nothing on the box, which keeps its labelled ones by itself
		pruneImages: ({ all, only }) =>
			conn.request("docker.image.prune", {
				all,
				...(only ? { only: [...only] } : {}),
			}),
		async volumes() {
			const rows = await conn.request("docker.volumes", {});
			return listed("volumes", VolumeWire, rows);
		},
		async volumeSizes() {
			const sizes = await conn.request("docker.volume.sizes", {});
			return Object.fromEntries(
				Object.entries(sizes).filter(
					(entry): entry is [string, number] =>
						Number.isSafeInteger(entry[1]) && (entry[1] as number) >= 0,
				),
			);
		},
		async removeVolume(volume) {
			assertDockerName(volume, "volume name");
			await conn.request("docker.volume.remove", { name: volume });
		},
		async networks() {
			const rows = await conn.request("docker.networks", {});
			return listed("networks", NetworkWire, rows);
		},
		diskUsage: () => conn.request("docker.disk", {}),
		watch(listener) {
			listeners.add(listener);
			if (!offEvent) {
				offEvent = conn.onEvent((event) => {
					if (event.topic === DOCKER_EVENT_TOPIC) onBoxEvent(event.data);
				});
				let was = conn.state.link;
				offState = conn.onState((state) => {
					// after a reconnect things may have changed in the meantime: say so, the readers ask again
					if (state.link === "online" && was !== "online")
						emit({ type: "resync" });
					was = state.link;
				});
			}
			return () => {
				listeners.delete(listener);
				if (listeners.size === 0) {
					offEvent?.();
					offState?.();
					offEvent = null;
					offState = null;
					clearTimeout(catchUp);
					catchUp = undefined;
				}
			};
		},
		logs,
		async exec(spec) {
			assertDockerId(spec.container);
			if (
				spec.argv.length === 0 ||
				spec.argv.length > L.EXEC_ARGS ||
				spec.argv.some((a) => Buffer.byteLength(a) > L.EXEC_ARG_BYTES)
			)
				throw new NeoError(
					"INVALID",
					`On ${name}, a command takes 1 to ${L.EXEC_ARGS} arguments of at most ${L.EXEC_ARG_BYTES / 1024} KiB each`,
				);
			if (spec.timeoutMs > L.EXEC_TIMEOUT_MS)
				throw new NeoError(
					"INVALID",
					`On ${name}, a command can run for at most ${L.EXEC_TIMEOUT_MS / 1000} seconds`,
				);
			return await conn.request("docker.exec", {
				id: await fullId(spec.container),
				argv: spec.argv,
				...(spec.workdir === undefined ? {} : { workdir: spec.workdir }),
				timeoutMs: spec.timeoutMs,
				maxBytes: Math.min(spec.maxBytes, L.EXEC_BYTES),
			});
		},

		buildImage: refuse("Building images"),
		tagImage: refuse("Tagging images"),
		removeImageTag: refuse("Building images"),
		createVolume: refuse("Creating volumes"),
		createNetwork: refuse("Creating networks"),
		removeNetwork: refuse("Removing networks"),
		runOnce: refuse("Running one-off containers"),
		runOnceStream: () => {
			throw lacking("Running one-off containers");
		},
		execStream: refuse("Copying data out of containers"),
		readVolume: () => {
			throw lacking("Looking into volumes");
		},
		removeVolumeReaders: refuse("Looking into volumes"),
		removeLabelled: refuse("Removing containers by label"),
		compose: {
			config: refuse("Apps"),
			mergedText: refuse("Apps"),
			// a box builds no image
			closedBuildInput: async () => null,
			up: refuse("Apps"),
			down: refuse("Apps"),
			action: refuse("Apps"),
			pull: refuse("Apps"),
			ps: refuse("Apps"),
			images: refuse("Apps"),
			commandLine: () => {
				throw lacking("Apps");
			},
		},
	};
}

/** The pty of a shell on the box, over its stream of frames. When the stream ends without the exit code, `lostText` says so. */
function ptyOver(stream: Duplex, lostText: string): ShellPty {
	const frames = new FrameDecoder();
	const data = new Set<(chunk: string) => void>();
	const exits = new Set<(e: { exitCode: number }) => void>();
	const early: Buffer[] = [];
	let exitCode: number | null = null;
	let killed = false;

	const output = (chunk: Buffer): void => {
		if (data.size === 0) {
			early.push(chunk);
			return;
		}
		// bytes, as a pty opened with `encoding: null` gives them (typed as string by the library)
		for (const listener of data) listener(chunk as unknown as string);
	};
	const exit = (code: number): void => {
		if (exitCode !== null) return;
		exitCode = code;
		for (const listener of exits) listener({ exitCode: code });
		stream.destroy();
	};
	const ended = (): void => {
		if (exitCode !== null) return;
		if (!killed) output(Buffer.from(lostText));
		exit(killed ? 0 : 255);
	};
	stream.on("data", (chunk: Buffer) => {
		try {
			for (const frame of frames.push(chunk)) {
				if (frame.type === "data") output(frame.data);
				else if (frame.type === "exit" && frame.data.length === 4)
					exit(frame.data.readInt32BE(0));
			}
		} catch {
			stream.destroy();
		}
	});
	stream.on("end", ended);
	stream.on("close", ended);
	stream.on("error", ended);
	const send = (bytes: Buffer): void => {
		if (exitCode === null && !stream.destroyed) stream.write(bytes);
	};

	return {
		onData(listener) {
			data.add(listener);
			for (const chunk of early.splice(0)) listener(chunk as unknown as string);
			return { dispose: () => void data.delete(listener) };
		},
		onExit(listener) {
			exits.add(listener);
			if (exitCode !== null)
				queueMicrotask(() => listener({ exitCode: exitCode as number }));
			return { dispose: () => void exits.delete(listener) };
		},
		write(input) {
			for (const frame of dataFrames(Buffer.from(input))) send(frame);
		},
		resize: (cols, rows) => send(resizeFrame(cols, rows)),
		pause: () => void stream.pause(),
		resume: () => void stream.resume(),
		kill() {
			killed = true;
			stream.destroy();
		},
	};
}
