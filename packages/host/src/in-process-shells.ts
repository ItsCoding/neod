import type {
	AttachOptions,
	PtyAttachment,
	RemoteSession,
	ShellPty,
} from "./ports.js";
import { chunkOf, writePty } from "./pty.js";

// Shells that live in this process, not in tmux (a shell in a container, here or on another box; a session on a saved server that
// has no tmux): one pty each, its output kept for a tab that comes back, any number of attachments (one controls, the others watch).
// Detaching does not end a shell; it ends when its program exits, when it is killed, or when this process stops.
// A box's agent process loads this file (through `container-shell.ts`): keep its imports light.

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
	paneCommand: string;
	createdAt: number;
	ring: Buffer;
	clients: number;
	listeners: Set<(chunk: Uint8Array) => void>;
	/** Attachments that asked to pause: the one shared pty is read only while nobody has. */
	paused: number;
	exits: Set<(code: number | null) => void>;
}

export interface InProcessShells {
	has(id: string): boolean;
	/** Keeps `pty` as the shell `id` of a target. The shell is over when the pty exits. */
	start(
		id: string,
		target: string,
		pty: ShellPty,
		options?: { paneCommand?: string },
	): void;
	list(target: string): RemoteSession[];
	/** Undefined when there is no such shell. */
	attach(id: string, options: AttachOptions): PtyAttachment | undefined;
	/** Ends the shell; false when there was none. */
	kill(id: string): boolean;
	/** The last `lines` lines of the output, or undefined when there is no such shell. */
	capture(id: string, lines: number): string | undefined;
	/** Ends every shell. */
	drain(): void;
}

export function createInProcessShells(
	options: { now?: () => number } = {},
): InProcessShells {
	const now = options.now ?? Date.now;
	const sessions = new Map<string, Entry>();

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
		has: (id) => sessions.has(id),

		start(id, target, pty, startOptions) {
			const entry: Entry = {
				pty,
				target,
				paneCommand: startOptions?.paneCommand ?? "sh",
				createdAt: now(),
				ring: Buffer.alloc(0),
				clients: 0,
				paused: 0,
				listeners: new Set(),
				exits: new Set(),
			};
			sessions.set(id, entry);
			pty.onData((data) => {
				const chunk = Buffer.from(chunkOf(data));
				entry.ring = Buffer.concat([entry.ring, chunk]).subarray(-RING_BYTES);
				for (const listener of entry.listeners) listener(chunk);
			});
			pty.onExit(({ exitCode }) => {
				if (sessions.get(id) === entry) sessions.delete(id);
				for (const cb of entry.exits) cb(exitCode);
			});
		},

		list: (target) =>
			[...sessions]
				.filter(([, entry]) => entry.target === target)
				.map(([id, entry]) => ({
					id,
					name: `neo-${id}`,
					createdAt: entry.createdAt,
					attachedClients: entry.clients,
					paneCommand: entry.paneCommand,
					cwd: "",
				})),

		attach(id, attach) {
			const entry = sessions.get(id);
			return entry ? attachTo(entry, attach) : undefined;
		},

		kill(id) {
			const entry = sessions.get(id);
			if (!entry) return false;
			sessions.delete(id);
			entry.pty.kill();
			return true;
		},

		capture(id, lines) {
			const entry = sessions.get(id);
			if (!entry) return undefined;
			const text = entry.ring.toString("utf8").replaceAll("\r\n", "\n");
			return text.split("\n").slice(-lines).join("\n");
		},

		drain() {
			for (const [id, entry] of [...sessions]) {
				sessions.delete(id);
				entry.pty.kill();
			}
		},
	};
}
