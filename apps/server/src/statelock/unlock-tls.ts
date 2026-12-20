import type { UnlockTlsSyncResult } from "@neo/shared";

// The lock page's certificate (docs/superpowers/specs/2026-11-26-state-encryption-design.md, 3). With the state lock configured,
// Caddy gets an extra exact-name certificate for the panel's own name (caddy-config.ts, `unlockCertificate`); this class asks
// the helper (`statelock.tls.sync`, root) to copy that one certificate and key to /etc/neo/unlock-tls, where the lock page can
// read them before the volume is open. The wildcard certificate and its key never leave the volume: the helper refuses any
// name but the panel's own and checks the certificate names exactly that.

const DAY_MS = 86_400_000;
/** After Caddy took a configuration the new certificate takes a while (a DNS challenge): look again at these delays. */
export const RETRY_DELAYS_MS = [
	30_000, 120_000, 300_000, 900_000, 1_800_000,
] as const;
/** The first copy after neo starts. */
export const FIRST_RUN_MS = 60_000;

export interface UnlockTlsSyncDeps {
	/** The helper's `statelock.tls.sync`. */
	sync: (name: string) => Promise<UnlockTlsSyncResult>;
	/** The panel's own name (`neo.<zone>`), or null while the gateway has no names. */
	panelName: () => string | null;
	log: { warn: (o: object, m: string) => void };
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (t: unknown) => void;
}

export class UnlockTlsSync {
	private timers = new Set<unknown>();
	private daily: unknown;
	private stopped = false;
	/** The retry chain that kick() started last; an older one stops when it sees a different number. */
	private chain = 0;
	private retryTimer: unknown;
	private running: Promise<void> = Promise.resolve();
	constructor(private readonly d: UnlockTlsSyncDeps) {}

	private set(fn: () => void, ms: number): unknown {
		const t = (this.d.setTimer ?? ((f, m) => setTimeout(f, m).unref()))(fn, ms);
		this.timers.add(t);
		return t;
	}

	/** One copy now. Serialised: two calls never run at once. Returns what the helper said, or null (no name, or a failure). */
	sync(): Promise<UnlockTlsSyncResult | null> {
		const run = this.running.then(async () => {
			const name = this.d.panelName();
			if (name === null) return null;
			try {
				return await this.d.sync(name);
			} catch (error) {
				// Only the kind of failure goes to the log: never a path, never key material.
				this.d.log.warn(
					{ name: error instanceof Error ? error.name : "unknown" },
					"the unlock page's certificate could not be copied",
				);
				return null;
			}
		});
		this.running = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	/**
	 * Caddy took a new configuration: copy now and again later until the certificate is there. There is one retry chain at a
	 * time: a new kick (every Caddy apply) puts the chain before it away and starts over, so the helper is not asked by several
	 * chains at once (review M8).
	 */
	kick(): void {
		if (this.stopped) return;
		this.clearRetry();
		const chain = ++this.chain;
		const attempt = (i: number) => {
			if (this.stopped || chain !== this.chain) return;
			void this.sync().then((r) => {
				if (r?.found || this.stopped || chain !== this.chain) return;
				const delay = RETRY_DELAYS_MS[i];
				if (delay !== undefined)
					this.retryTimer = this.set(() => attempt(i + 1), delay);
			});
		};
		this.retryTimer = this.set(() => attempt(0), RETRY_DELAYS_MS[0]);
	}

	private clearRetry(): void {
		if (this.retryTimer === undefined) return;
		(this.d.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout)))(
			this.retryTimer,
		);
		this.timers.delete(this.retryTimer);
		this.retryTimer = undefined;
	}

	/** The daily copy (a renewed certificate), and a first one a minute after neo starts. */
	start(): void {
		this.stopped = false;
		this.set(() => void this.sync(), FIRST_RUN_MS);
		const every = (this.d.setTimer ?? ((f, m) => setInterval(f, m).unref()))(
			() => void this.sync(),
			DAY_MS,
		);
		this.daily = every;
	}

	stop(): void {
		this.stopped = true;
		const clear =
			this.d.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout));
		for (const t of this.timers) clear(t);
		this.timers.clear();
		if (this.daily !== undefined)
			(this.d.clearTimer ?? ((t) => clearInterval(t as NodeJS.Timeout)))(
				this.daily,
			);
		this.daily = undefined;
	}
}
