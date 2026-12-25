import {
	type AttentionItem,
	type LockoutCheckResult,
	LockoutLogin,
} from "@neo/shared";

// Home's item for what would lock the owner out after the next reboot (review m8). The installer checks this once, when it makes
// neo-locked.target the default target, but later changes (a certificate copy that stopped, an sshd drop-in that now wins over
// ours, a key file that was emptied) would only show at the next reboot, when the host is locked and nobody can fix it from the
// couch. The helper's read-only `statelock.lockout.check` asks the same questions on the running host; this class asks it a minute
// after neo starts and every few hours, and Home shows one warning for as long as it names a problem.

export const LOCKOUT_FIRST_RUN_MS = 60_000;
export const LOCKOUT_INTERVAL_MS = 6 * 3600_000;
/** How often a watch with `enabled` looks whether the host has become encrypted. */
export const LOCKOUT_FOLLOW_MS = 60_000;
const HREF = "/settings/sign-in";
/** On a preboot host the problems are about the unlock environment: that is the Encryption card on the same page. */
const PREBOOT_HREF = `${HREF}#encryption`;
const TITLE =
	"After a reboot this host may not be reachable while it is locked";

export interface LockoutWatchDeps {
	/** The helper's `statelock.lockout.check`. */
	check: (args: {
		login: string;
		addresses: string[];
	}) => Promise<LockoutCheckResult>;
	/** The ssh login user (NEO_LOGIN_USER), or undefined when none is known. */
	login: () => string | undefined;
	/**
	 * False on a preboot host: its check (the pinned unlock environment passes `neo-preboot check` and holds an ssh key) needs neither the
	 * login user nor the addresses, so neither is asked for nor required. Default: true (the bind lock's check).
	 */
	needsLogin?: boolean | (() => boolean);
	/**
	 * Whether the host is encrypted right now. Asked before every check and every minute: a host that gets its preboot.conf while neod
	 * runs is checked at once, not at the next 6 h round. Absent: always.
	 */
	enabled?: () => boolean;
	/** The LAN and Tailscale addresses of this host (as far as there are any). */
	addresses: () => Promise<string[]>;
	log: { warn: (o: object, m: string) => void };
	setTimer?: (fn: () => void, ms: number) => unknown;
	setRepeat?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (t: unknown) => void;
}

/** A failed check is asked once more after this, outside the 6 h interval (review 4, m4: neo-helper may still be restarting by an update). */
export const LOCKOUT_RETRY_MS = 5 * 60_000;
const COULD_NOT_RUN =
	"the lockout check could not run (the helper did not answer, or answered too late), so nobody knows whether ssh and the lock page work while the host is locked: run install/verify.sh on the host";

export class LockoutWatch {
	private problems: string[] | null = null;
	/** Failed checks in a row (review 3, p10). */
	private failures = 0;
	private timers: unknown[] = [];
	private wasEnabled = false;
	private running: Promise<void> = Promise.resolve();
	constructor(private readonly d: LockoutWatchDeps) {}

	/** False on a preboot host (`needsLogin` of the deps). */
	private needsLogin(): boolean {
		return (
			(typeof this.d.needsLogin === "function"
				? this.d.needsLogin()
				: this.d.needsLogin) !== false
		);
	}

	/**
	 * One check now. Serialised. A single failure after an answer keeps that answer (a helper restart is not news); a failure with no
	 * answer before it, or a second one in a row, becomes the item itself, so a check that cannot run never leaves Home silent
	 * (review 3, p10). Failures are logged without a detail.
	 */
	run(): Promise<void> {
		const next = this.running.then(async () => {
			if (this.d.enabled && !this.d.enabled()) {
				this.problems = null;
				return;
			}
			const login = this.d.login();
			const needsLogin = this.needsLogin();
			if (needsLogin && (login === undefined || login === "")) {
				this.problems = [
					"no login user is known (NEO_LOGIN_USER in neo.env), so ssh while the host is locked cannot be checked",
				];
				return;
			}
			// What the helper's op accepts (the schema it validates with): anything else is not sent (review 4, m3).
			if (needsLogin && !LockoutLogin.safeParse(login).success) {
				this.problems = [
					"the login user in neo.env (NEO_LOGIN_USER) is not a plain lower-case user name of at most 32 characters, so ssh while the host is locked cannot be checked here: run install/verify.sh on the host",
				];
				return;
			}
			try {
				const addresses = needsLogin
					? (await this.d.addresses()).slice(0, 3)
					: [];
				this.problems = (
					await this.d.check({ login: login ?? "", addresses })
				).problems;
				this.failures = 0;
			} catch {
				this.failures++;
				this.d.log.warn({}, "the lockout check could not run");
				if (this.failures >= 2) this.problems = [COULD_NOT_RUN];
				// The first failure shows nothing (an update may be restarting neo-helper right now): one retry in 5 minutes decides.
				else this.retryLater();
			}
		});
		this.running = next;
		return next;
	}

	private retryLater(): void {
		const once = this.d.setTimer ?? ((f, m) => setTimeout(f, m).unref());
		this.timers.push(once(() => void this.run(), LOCKOUT_RETRY_MS));
	}

	attention(): AttentionItem[] {
		if (!this.problems || this.problems.length === 0) return [];
		// the schema's detail is at most 500 characters: the first problems in full, the rest counted
		let detail = "";
		let shown = 0;
		for (const p of this.problems) {
			const next = detail === "" ? p : `${detail} ${p}`;
			if (next.length > 440) break;
			detail = next;
			shown++;
		}
		if (shown < this.problems.length) {
			const more = this.problems.length - shown;
			detail = `${detail === "" ? this.problems[0]?.slice(0, 400) : detail} (+${more} more; run verify.sh)`;
		}
		return [
			{
				id: "state-lock-lockout",
				level: "warn",
				title: TITLE,
				detail: detail.slice(0, 500),
				href: this.needsLogin() ? HREF : PREBOOT_HREF,
			},
		];
	}

	start(): void {
		const once = this.d.setTimer ?? ((f, m) => setTimeout(f, m).unref());
		const every = this.d.setRepeat ?? ((f, m) => setInterval(f, m).unref());
		this.timers.push(once(() => void this.run(), LOCKOUT_FIRST_RUN_MS));
		this.timers.push(every(() => void this.run(), LOCKOUT_INTERVAL_MS));
		if (this.d.enabled) {
			const enabled = this.d.enabled;
			this.wasEnabled = enabled();
			this.timers.push(
				every(() => {
					const now = enabled();
					if (now && !this.wasEnabled) void this.run();
					if (!now) this.problems = null;
					this.wasEnabled = now;
				}, LOCKOUT_FOLLOW_MS),
			);
		}
	}

	stop(): void {
		const clear =
			this.d.clearTimer ??
			((t) => {
				clearTimeout(t as NodeJS.Timeout);
				clearInterval(t as NodeJS.Timeout);
			});
		for (const t of this.timers) clear(t);
		this.timers = [];
	}
}
