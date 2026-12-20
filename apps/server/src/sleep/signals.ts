// The two activity signals of a sleeping target that neo measures itself (scale-to-zero spec 6): the gateway's access
// log and the containers' network and CPU. A missing signal always counts as activity: it can only delay a sleep.
import { randomBytes } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { request } from "node:http";
import { dirname } from "node:path";
import type { ContainerRecord } from "@neo/host";
import type { ActivitySnapshot } from "@neo/shared";

/**
 * The `Host` of neo's own ping through Caddy's heartbeat socket starts with this; the rest is random for each ping, so
 * that only a line Caddy wrote for a ping neo sent counts (any local program can send datagrams to the log port).
 */
export const HEARTBEAT_HOST = "neo-heartbeat";
/** The log counts as dead when no heartbeat line arrived for this long (three pings). */
const BEAT_STALE_MS = 100_000;
const MAX_LINE = 16 * 1024;

/** Removes a socket left over by a crashed neo; anything else at the path stops the start. */
export function clearSocket(path: string): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o711 });
	try {
		if (!lstatSync(path).isSocket())
			throw new Error(`${path} exists and is not a socket`);
		unlinkSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

/**
 * Receives Caddy's filtered access log, one JSON line per UDP datagram on the loopback, and says which name was asked.
 * A datagram socket never makes Caddy wait, however slow or stuck neo is (Caddy's writer to a stream socket blocks every
 * request of every opted-in app once neo stops reading). What neo cannot take is dropped, which only makes a stack look
 * quieter for a moment. Anything on the host can send a datagram, so a line can only keep a stack awake, and the
 * heartbeat that proves the log flows carries a random part that only Caddy's own line for neo's ping can repeat. A flood
 * of datagrams costs neo a JSON parse each, as far as the kernel's bounded queue lets through.
 */
export class AccessLog {
	private socket: Socket | undefined;
	private beatAt = Number.NEGATIVE_INFINITY;
	/** The port bound, once listening. */
	port = 0;
	/** The port that was asked for, when it was taken and another one was bound. */
	movedFrom: number | null = null;
	/** The pings neo sent that Caddy has not logged yet, by their random part. */
	private readonly pings = new Map<string, number>();

	constructor(
		private readonly d: {
			/** 0 takes a free one. */
			port: number;
			heartbeat: string;
			now: () => number;
			onRequest: (host: string, status: number) => void;
		},
	) {}

	/**
	 * Binds the port asked for; when something else holds it (a stack that publishes it, a host-network container, any
	 * program), a free loopback port, which `port` then says: the gateway's configuration follows it.
	 */
	async listen(): Promise<void> {
		this.movedFrom = null;
		let socket: Socket;
		try {
			socket = await this.bind(this.d.port);
		} catch (error) {
			if (this.d.port === 0) throw error;
			socket = await this.bind(0);
			this.movedFrom = this.d.port;
		}
		socket.on("error", () => {});
		socket.on("message", (message) => {
			if (message.length > MAX_LINE) return;
			for (const part of message.toString("utf8").split("\n"))
				if (part) this.line(part);
		});
		this.port = socket.address().port;
		this.socket = socket;
	}

	private bind(port: number): Promise<Socket> {
		const socket = createSocket("udp4");
		return new Promise<Socket>((resolve, reject) => {
			socket.once("error", (error) => {
				socket.close();
				reject(error);
			});
			socket.bind(port, "127.0.0.1", () => resolve(socket));
		});
	}

	private line(text: string): void {
		let entry: { request?: { host?: unknown }; status?: unknown };
		try {
			entry = JSON.parse(text);
		} catch {
			return;
		}
		const host = entry?.request?.host;
		if (typeof host !== "string" || typeof entry.status !== "number") return;
		const name = host.toLowerCase().replace(/:\d+$/, "");
		if (name.startsWith(HEARTBEAT_HOST)) {
			// only the answer to a ping of ours, once
			const nonce = name.slice(HEARTBEAT_HOST.length + 1);
			if (this.pings.delete(nonce)) this.beatAt = this.d.now();
			return;
		}
		this.d.onRequest(name, entry.status);
	}

	/** Asks Caddy to log one line, so that a dead log (or a dead Caddy) is noticed. */
	beat(): void {
		const nonce = randomBytes(12).toString("hex");
		const now = this.d.now();
		for (const [old, at] of this.pings)
			if (now - at > BEAT_STALE_MS) this.pings.delete(old);
		this.pings.set(nonce, now);
		request(
			{
				socketPath: this.d.heartbeat,
				headers: { host: `${HEARTBEAT_HOST}-${nonce}` },
				timeout: 2000,
				agent: false,
			},
			(res) => res.resume(),
		)
			.on("timeout", function (this: { destroy(): void }) {
				this.destroy();
			})
			.on("error", () => {})
			.end();
	}

	healthy(): boolean {
		return this.d.now() - this.beatAt < BEAT_STALE_MS;
	}

	async close(): Promise<void> {
		const socket = this.socket;
		this.socket = undefined;
		if (socket) await new Promise<void>((resolve) => socket.close(resolve));
	}
}

const WINDOW_S = 5 * 60;
const MAX_BYTES = 64 * 1024;
/** Of one core. */
const MAX_CORES = 0.05;
/** A longer pause between readings breaks the window. */
const MAX_GAP_S = 150;

interface Sample {
	seconds: number;
	/** By stack; a stack without a complete reading is absent. */
	stacks: Map<string, { bytes: number; coreSeconds: number }>;
}

/**
 * Network and CPU of the stacks over the last five minutes, from the Activity collector's container counters. A stack is
 * busy when it moved more than 64 KB, used more than 5 % of a core on average, or the five minutes are not fully known.
 */
export class StackUsage {
	private samples: Sample[] = [];
	private last: number | null = null;

	constructor(
		private readonly d: {
			now: () => number;
			collect: () => Promise<ActivitySnapshot>;
			containers: () => Promise<ContainerRecord[]>;
		},
	) {}

	async sample(): Promise<void> {
		let snapshot: ActivitySnapshot;
		let containers: ContainerRecord[];
		try {
			[snapshot, containers] = [
				await this.d.collect(),
				await this.d.containers(),
			];
		} catch {
			this.samples = [];
			this.last = null;
			return;
		}
		const at = this.d.now();
		const seconds = this.last === null ? 0 : (at - this.last) / 1000;
		this.last = at;
		const docker = snapshot.sources.docker;
		if (!docker.ok || docker.reason !== null || seconds > MAX_GAP_S) {
			this.samples = [];
			return;
		}
		if (seconds <= 0) return;
		const running = new Map<string, number>();
		for (const c of containers)
			if (c.state === "running" && c.project)
				running.set(c.project, (running.get(c.project) ?? 0) + 1);
		const stacks: Sample["stacks"] = new Map();
		for (const [stack, count] of running) {
			const rows = snapshot.rows.filter(
				(r) => r.kind === "container" && r.stack === stack,
			);
			// a container the collector sees for the first time has no numbers yet
			if (rows.length < count) continue;
			stacks.set(stack, {
				bytes: rows.reduce((n, r) => n + r.netRxBps + r.netTxBps, 0) * seconds,
				coreSeconds:
					(rows.reduce((n, r) => n + r.cpuPct, 0) / 100) *
					snapshot.hostCpuCount *
					seconds,
			});
		}
		this.samples.unshift({ seconds, stacks });
		let kept = 0;
		let total = 0;
		while (kept < this.samples.length && total < WINDOW_S)
			total += (this.samples[kept++] as Sample).seconds;
		this.samples.length = kept;
	}

	busy(stack: string): boolean {
		return this.why(stack) !== null;
	}

	/** What keeps the stack awake: no complete five minutes of readings yet, its network traffic, or its CPU. */
	why(stack: string): "measuring" | "network" | "cpu" | null {
		let seconds = 0;
		let bytes = 0;
		let coreSeconds = 0;
		for (const sample of this.samples) {
			const value = sample.stacks.get(stack);
			if (!value) return "measuring";
			seconds += sample.seconds;
			bytes += value.bytes;
			coreSeconds += value.coreSeconds;
		}
		if (seconds < WINDOW_S) return "measuring";
		if (bytes > MAX_BYTES) return "network";
		return coreSeconds / seconds > MAX_CORES ? "cpu" : null;
	}
}
