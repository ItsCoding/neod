import { chmod, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { NeoError } from "@neo/shared";

// The console of a machine on a second box: its screen is a unix socket on that box (RFB), which the agent hands over as a byte stream
// (`vm.console`). Everything on box 1 (the console page, screenshots, input) wants a unix socket of its own host, so the bridge makes one:
// a socket in a folder only neo can enter (0700), itself 0600, that copies bytes both ways to one stream per viewer. It goes away with
// its last viewer, and a socket nobody connects to goes away after a while.

const DEFAULT_IDLE_MS = 30_000;

interface Bridge {
	path: string;
	server: net.Server;
	viewers: number;
	clients: Set<net.Socket>;
	/** The stream opened when the socket was asked for (it checked that the machine has a screen); the first viewer takes it. */
	first: Duplex | null;
	everViewed: boolean;
	idle: ReturnType<typeof setTimeout> | undefined;
	closed: boolean;
}

export interface ConsoleBridgeOptions {
	/** Opens the byte stream of a machine's screen on the box. */
	open(name: string): Promise<Duplex>;
	/** Where the private folder is made (default the temporary directory). */
	baseDir?: string;
	/** How long a socket nobody has connected to lives (default 30 s). */
	idleMs?: number;
}

export class ConsoleBridge {
	private dir: Promise<string> | null = null;
	private readonly bridges = new Map<string, Bridge>();
	private readonly all = new Set<Bridge>();
	private seq = 0;
	private disposed = false;

	constructor(private readonly o: ConsoleBridgeOptions) {}

	/** The socket of box 1 that shows the screen of `name`. The same socket is given again while it lives. */
	async socketFor(name: string): Promise<string> {
		if (this.disposed)
			throw new NeoError("UNAVAILABLE", "The console is not available");
		const live = this.bridges.get(name);
		if (live && !live.closed) {
			if (live.viewers === 0) this.armIdle(live);
			return live.path;
		}
		// opening the stream now is the check: a machine that is not there, not running or not allowed says so here
		const first = await this.o.open(name);
		// until a viewer takes it, nobody listens to it: a failing stream must not become an uncaught error
		first.on("error", () => {});
		const dir = await this.folder().catch((error: unknown) => {
			first.destroy();
			throw error;
		});
		const bridge: Bridge = {
			path: join(dir, `${++this.seq}.sock`),
			server: net.createServer(),
			viewers: 0,
			clients: new Set(),
			first,
			everViewed: false,
			idle: undefined,
			closed: false,
		};
		bridge.server.on("connection", (client) =>
			this.viewer(name, bridge, client),
		);
		bridge.server.on("error", () => void this.close(name, bridge));
		try {
			await new Promise<void>((resolve, reject) => {
				bridge.server.once("error", reject);
				bridge.server.listen(bridge.path, () => {
					bridge.server.off("error", reject);
					resolve();
				});
			});
			await chmod(bridge.path, 0o600);
		} catch (error) {
			first.destroy();
			bridge.closed = true;
			throw error;
		}
		this.bridges.set(name, bridge);
		this.all.add(bridge);
		this.armIdle(bridge);
		return bridge.path;
	}

	/** Closes every socket and removes the folder. */
	async dispose(): Promise<void> {
		this.disposed = true;
		for (const bridge of [...this.all]) await this.close(null, bridge);
		const dir = this.dir;
		this.dir = null;
		if (dir) await rm(await dir, { recursive: true, force: true });
	}

	private folder(): Promise<string> {
		this.dir ??= mkdtemp(join(this.o.baseDir ?? tmpdir(), "neo-console-"));
		return this.dir;
	}

	private armIdle(bridge: Bridge): void {
		if (bridge.idle) clearTimeout(bridge.idle);
		bridge.idle = setTimeout(() => {
			if (bridge.viewers === 0) void this.close(null, bridge);
		}, this.o.idleMs ?? DEFAULT_IDLE_MS);
		bridge.idle.unref();
	}

	private viewer(name: string, bridge: Bridge, client: net.Socket): void {
		bridge.viewers++;
		bridge.clients.add(client);
		bridge.everViewed = true;
		if (bridge.idle) clearTimeout(bridge.idle);
		let up: Duplex | null = null;
		let over = false;
		const leave = (): void => {
			if (over) return;
			over = true;
			client.destroy();
			up?.destroy();
			bridge.viewers--;
			bridge.clients.delete(client);
			// the last viewer takes the socket with it
			if (bridge.viewers === 0) void this.close(name, bridge);
		};
		client.on("close", leave);
		client.on("error", leave);
		// bytes that arrive while the stream to the box is still being opened wait in the socket
		client.pause();
		const taken = bridge.first;
		bridge.first = null;
		(taken ? Promise.resolve(taken) : this.o.open(name)).then(
			(stream) => {
				if (over) return stream.destroy();
				up = stream;
				stream.on("error", leave);
				stream.on("close", leave);
				client.pipe(stream);
				stream.pipe(client);
				client.resume();
			},
			() => leave(),
		);
	}

	private async close(name: string | null, bridge: Bridge): Promise<void> {
		if (bridge.closed) return;
		bridge.closed = true;
		if (bridge.idle) clearTimeout(bridge.idle);
		this.all.delete(bridge);
		for (const client of bridge.clients) client.destroy();
		bridge.first?.destroy();
		bridge.first = null;
		for (const [key, value] of this.bridges)
			if (value === bridge && (name === null || key === name))
				this.bridges.delete(key);
		await new Promise<void>((resolve) => bridge.server.close(() => resolve()));
		await rm(bridge.path, { force: true });
	}
}
