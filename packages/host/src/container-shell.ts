import { type IPty, spawn } from "@lydell/node-pty";
import type { TerminalTarget } from "@neo/shared";
import { ContainerId } from "@neo/shared/docker";
import { NeoError } from "@neo/shared/errors";
import type { BoxedDocker } from "./box/boxed-docker.js";
import { dockerEnv } from "./docker/env.js";
import type {
	AttachOptions,
	DockerDriver,
	PtyAttachment,
	RemoteSession,
	ShellPty,
	TerminalDriver,
	TerminalSpec,
} from "./ports.js";
import { chunkOf, writePty } from "./pty.js";

/** What runs in the container: bash when it has one, else sh (the Global Constraints' command, `docker exec -it <id> sh -c '<this>'`). */
export const CONTAINER_SHELL_SCRIPT =
	"command -v bash >/dev/null && exec bash || exec sh";

/** The arguments of the `docker` call that opens a shell in a container. `id` is checked: it never starts a flag. */
export function containerShellArgs(id: string): string[] {
	if (!ContainerId.safeParse(id).success)
		throw new NeoError("INVALID", "not a valid container id");
	return ["exec", "-it", id, "sh", "-c", CONTAINER_SHELL_SCRIPT];
}

/**
 * The id of a container target: the 12 characters `docker ps` prints (a target id is a `ResourceName`, at most 63 characters,
 * and a full container id has 64; docker takes the short one everywhere).
 */
export const targetIdOf = (containerId: string): string =>
	containerId.slice(0, 12);

/** Output kept per shell: replayed to a new attachment and returned by `capture`. */
const RING_BYTES = 256 * 1024;

/** OSC 52 (`ESC ] 52 ; ... BEL|ST`): a copy is an event, not screen content, so a replay leaves it out. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: ESC and BEL are the sequence
const CLIPBOARD_WRITE = /\x1b\]52;[^\x07\x1b]*(?:\x07|\x1b\\)/g;
const withoutClipboardWrites = (ring: Buffer): Buffer =>
	ring.includes(0x1b)
		? Buffer.from(
				ring.toString("latin1").replace(CLIPBOARD_WRITE, ""),
				"latin1",
			)
		: ring;

interface Entry {
	pty: ShellPty;
	target: string;
	createdAt: number;
	ring: Buffer;
	clients: number;
	listeners: Set<(chunk: Uint8Array) => void>;
	/** Attachments that asked to pause: the one shared pty is read only while nobody has. */
	paused: number;
	exits: Set<(code: number | null) => void>;
}

export interface ContainerShellOptions {
	/** The driver of the host and the machines; it gets every call that is not about a container. */
	inner: TerminalDriver;
	/** The containers (running ones are the targets). */
	docker: Pick<DockerDriver, "containers">;
	/** Starts the shell of the container `id` under a pseudo-terminal (the real host: `docker exec -it`; a test or the mock: any program). */
	spawnShell(id: string, size: { cols: number; rows: number }): IPty;
	/** The containers of the other boxes: targets too, with their shell opened on their box. */
	boxes?: Pick<BoxedDocker, "nameOf" | "shell"> & {
		remote: Pick<BoxedDocker["remote"], "containers">;
	};
	now?: () => number;
}

const HOST: TerminalTarget = { id: "host", label: "This host", kind: "host" };

/**
 * Adds the containers to a terminal driver: every running container is a target, and a session on it is one shell in a pty of
 * this process, with no tmux (the same `docker exec` that `container_exec` uses, with a terminal). Detaching does not end the
 * shell, a mirror cannot write or resize, and the session is over when the process exits (or the container stops, which ends it).
 * A neo restart ends them: nothing outlives the process, and the registry marks the sessions ended at its next listing.
 * A target is a container id (12 to 64 hex digits, so it is never a machine's name unless a machine is named like one: the
 * machines win). A container of this server comes before one of another box that claims the same id.
 */
export function withContainerShells(
	options: ContainerShellOptions,
): TerminalDriver {
	const { inner, docker, spawnShell, boxes } = options;
	const now = options.now ?? Date.now;
	const sessions = new Map<string, Entry>();

	async function isContainerTarget(target: string | undefined) {
		if (target === undefined || !ContainerId.safeParse(target).success)
			return false;
		const machines = (await inner.targets?.().catch(() => [])) ?? [];
		return !machines.some((t) => t.id === target && t.kind === "vm");
	}

	const forTarget = (target: string): RemoteSession[] =>
		[...sessions]
			.filter(([, entry]) => entry.target === target)
			.map(([id, entry]) => ({
				id,
				name: `neo-${id}`,
				createdAt: entry.createdAt,
				attachedClients: entry.clients,
				paneCommand: "sh",
				cwd: "",
			}));

	function attachTo(entry: Entry, attach: AttachOptions): PtyAttachment {
		const control = attach.mode === "control";
		if (control) entry.pty.resize(attach.cols, attach.rows);
		entry.clients += 1;
		let open = true;
		let paused = false;
		const setPaused = (value: boolean) => {
			if (paused === value) return;
			paused = value;
			entry.paused += value ? 1 : -1;
			if (value && entry.paused === 1) entry.pty.pause();
			if (!value && entry.paused === 0) entry.pty.resume();
		};
		let onData: ((chunk: Uint8Array) => void) | undefined;
		let onExit: ((code: number | null) => void) | undefined;
		const forward = (chunk: Uint8Array) => onData?.(chunk);
		const exited = (code: number | null) => onExit?.(code);
		entry.listeners.add(forward);
		entry.exits.add(exited);
		return {
			pause: () => open && setPaused(true),
			resume: () => setPaused(false),
			onData(cb) {
				onData = cb;
				const replay =
					attach.replay === false
						? Buffer.alloc(0)
						: withoutClipboardWrites(entry.ring);
				if (replay.length > 0) queueMicrotask(() => open && cb(replay));
			},
			onExit(cb) {
				onExit = cb;
			},
			write(data) {
				if (control && open) writePty(entry.pty, data);
			},
			resize(cols, rows) {
				if (control && open) entry.pty.resize(cols, rows);
			},
			close() {
				if (!open) return;
				setPaused(false);
				open = false;
				entry.clients -= 1;
				entry.listeners.delete(forward);
				entry.exits.delete(exited);
			},
		};
	}

	return {
		...inner,

		async targets() {
			const base = (await inner.targets?.()) ?? [HOST];
			// A Docker that does not answer takes the containers out of the list, never the host and the machines with them.
			const local = await docker.containers({ all: true }).catch(() => []);
			const here = new Set(local.map((c) => targetIdOf(c.id)));
			const away = boxes
				? (await boxes.remote.containers()).filter(
						(c) => !here.has(targetIdOf(c.id)),
					)
				: [];
			const containers = [
				...local
					.filter((c) => c.state === "running")
					.map(
						(c): TerminalTarget => ({
							id: targetIdOf(c.id),
							label: c.name,
							kind: "container",
							...(c.stack ? { stack: c.stack } : {}),
						}),
					),
				...away
					.filter((c) => c.state === "running")
					.map(
						(c): TerminalTarget => ({
							id: targetIdOf(c.id),
							label: `${c.name} (${boxes?.nameOf(c.box)})`,
							kind: "container",
							box: c.box,
						}),
					),
			].sort((a, b) => a.label.localeCompare(b.label));
			return [...base, ...containers];
		},

		async ensure(spec: TerminalSpec) {
			if (!(await isContainerTarget(spec.target))) return inner.ensure(spec);
			if (spec.command !== undefined || spec.cwd !== undefined)
				throw new NeoError(
					"INVALID",
					"A shell in a container takes no command and no folder",
				);
			const named = (c: { id: string }) => targetIdOf(c.id) === spec.target;
			const here = (await docker.containers({ all: true })).find(named);
			const away = here
				? undefined
				: (await boxes?.remote.containers())?.find(named);
			const container = here ?? away;
			if (!container)
				throw new NeoError("NOT_FOUND", "The container does not exist");
			if (container.state !== "running")
				throw new NeoError("CONFLICT", `${container.name} is not running`);
			if (sessions.has(spec.id)) return;
			const size = { cols: 80, rows: 24 };
			const pty =
				away && boxes
					? await boxes.shell(away.box, away.id, size)
					: spawnShell(spec.target, size);
			// opening a shell on another box takes a moment: the same session may have been asked twice
			if (sessions.has(spec.id)) {
				pty.kill();
				return;
			}
			const entry: Entry = {
				pty,
				target: spec.target,
				createdAt: now(),
				ring: Buffer.alloc(0),
				clients: 0,
				paused: 0,
				listeners: new Set(),
				exits: new Set(),
			};
			sessions.set(spec.id, entry);
			pty.onData((data) => {
				const chunk = Buffer.from(chunkOf(data));
				entry.ring = Buffer.concat([entry.ring, chunk]).subarray(-RING_BYTES);
				for (const listener of entry.listeners) listener(chunk);
			});
			pty.onExit(({ exitCode }) => {
				if (sessions.get(spec.id) === entry) sessions.delete(spec.id);
				for (const cb of entry.exits) cb(exitCode);
			});
		},

		async list(target) {
			if (!(await isContainerTarget(target))) return inner.list(target);
			return forTarget(target as string);
		},

		async attach(id, attach) {
			const entry = sessions.get(id);
			if (entry) return attachTo(entry, attach);
			if (await isContainerTarget(attach.target))
				throw new NeoError("NOT_FOUND", "The shell in the container has ended");
			return inner.attach(id, attach);
		},

		async kill(id, target) {
			const entry = sessions.get(id);
			if (entry) {
				sessions.delete(id);
				entry.pty.kill();
				return;
			}
			if (await isContainerTarget(target)) return;
			return inner.kill(id, target);
		},

		async capture(id, lines, target) {
			const entry = sessions.get(id);
			if (entry) {
				const text = entry.ring.toString("utf8").replaceAll("\r\n", "\n");
				return text.split("\n").slice(-lines).join("\n");
			}
			if (await isContainerTarget(target))
				throw new NeoError("NOT_FOUND", "The shell in the container has ended");
			return inner.capture(id, lines, target);
		},

		async paneCwd(id, target) {
			if (sessions.has(id) || (await isContainerTarget(target))) return null;
			return inner.paneCwd ? inner.paneCwd(id, target) : null;
		},

		async storePaste(paste) {
			if (await isContainerTarget(paste.target))
				throw new NeoError(
					"INVALID",
					"A file cannot be pasted into a shell in a container",
				);
			if (!inner.storePaste)
				throw new NeoError("INVALID", "This target cannot take pasted files");
			return inner.storePaste(paste);
		},

		async removePaste(target, name) {
			if (await isContainerTarget(target)) return;
			return inner.removePaste?.(target, name);
		},

		async sweepPaste(target) {
			if (await isContainerTarget(target)) return;
			return inner.sweepPaste?.(target);
		},

		async drain() {
			for (const [id, entry] of [...sessions]) {
				sessions.delete(id);
				entry.pty.kill();
			}
			await inner.drain?.();
		},
	};
}

/** The real host: `docker exec -it <id> sh -c '…'` under a pty, with the same clean environment as every other docker call (D2). */
export function dockerShellSpawner(
	options: { dockerConfigDir?: string; home?: string } = {},
): ContainerShellOptions["spawnShell"] {
	return (id, size) =>
		spawn("docker", containerShellArgs(id), {
			name: "xterm-256color",
			cols: size.cols,
			rows: size.rows,
			env: dockerEnv(
				{ TERM: "xterm-256color" },
				{
					...(options.dockerConfigDir
						? { configDir: options.dockerConfigDir }
						: {}),
					...(options.home ? { home: options.home } : {}),
				},
			),
			encoding: null,
		});
}

/** The mock host: a local `sh -i` stands in for the shell of a container (the mock containers have no process to enter). */
export function localShellSpawner(): ContainerShellOptions["spawnShell"] {
	return (_id, size) =>
		spawn("/bin/sh", ["-i"], {
			name: "xterm-256color",
			cols: size.cols,
			rows: size.rows,
			cwd: process.env.HOME ?? process.cwd(),
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HOME: process.env.HOME ?? "/",
				LANG: "C.UTF-8",
				TERM: "xterm-256color",
			},
			encoding: null,
		});
}
