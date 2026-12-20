import { lastPlanned } from "../time.js";
import type { ServerRecord } from "./store.js";

// The daily scan of the saved servers (S1): at 12:00 host time neo looks at each server for compose projects that are neither backed
// up nor ignored. What it finds is kept per server (`ServersService.scan`); the message on Home and the list in the server's details
// read it from there. A server with a backup or restore running waits (the next look at the clock tries again), so a scan never adds
// load to a backup.

/** When the daily scan runs, host time. */
export const SCAN_AT = "12:00";
/** How often the clock is looked at. */
const CHECK_MS = 10 * 60_000;
/** The first look after neo starts. */
const FIRST_MS = 60_000;

export interface ScanSchedulerDeps {
	/** The saved servers. */
	servers: () => ServerRecord[];
	scan: (id: string) => Promise<unknown>;
	/** A backup or restore of one of the server's items is running. */
	busy: (serverId: string) => boolean;
	clock: () => number;
	zone: () => string;
	onError?: (what: string, error: unknown) => void;
}

export class ScanScheduler {
	private timer: ReturnType<typeof setInterval> | undefined;
	private first: ReturnType<typeof setTimeout> | undefined;
	private ticking = false;

	constructor(private readonly d: ScanSchedulerDeps) {}

	/**
	 * Whether a server is due: 12:00 has passed since its last scan (or, never scanned, since it was added), the SSH user is not known
	 * to lack docker (a server of folders only has nothing to scan), and nothing of it is running.
	 */
	due(server: ServerRecord, now: number): boolean {
		if (server.rights && !server.rights.docker) return false;
		if (!server.hostKey) return false;
		const planned = lastPlanned(now, SCAN_AT, [], this.d.zone());
		if (planned === null) return false;
		return (server.scan?.at ?? server.createdAt) < planned;
	}

	/** One look at the clock: scans the servers that are due, one after the other. Returns the ids it scanned. */
	async tick(): Promise<string[]> {
		if (this.ticking) return [];
		this.ticking = true;
		const done: string[] = [];
		try {
			for (const server of this.d.servers()) {
				const now = this.d.clock();
				if (!this.due(server, now) || this.d.busy(server.id)) continue;
				try {
					await this.d.scan(server.id);
					done.push(server.id);
				} catch (error) {
					this.d.onError?.("the scan of a server failed", error);
				}
			}
		} finally {
			this.ticking = false;
		}
		return done;
	}

	start(): void {
		if (this.timer) return;
		const run = () =>
			void this.tick().catch((error) =>
				this.d.onError?.("the scan of the servers failed", error),
			);
		this.timer = setInterval(run, CHECK_MS);
		this.timer.unref();
		this.first = setTimeout(run, FIRST_MS);
		this.first.unref();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		if (this.first) clearTimeout(this.first);
		this.timer = undefined;
		this.first = undefined;
	}
}
