// The per-address limiter of wrong passwords, shared by the lock page of the state lock (web.ts) and the one of the unlock environment
// (../preboot/page-server.ts). Node built-ins only (no imports at all): it is copied into the initramfs image.

export const RATE_WINDOW_MS = 15 * 60 * 1000;
export const RATE_MAX_PER_IP = 5;
export const BACKOFF_AFTER = 10;
export const BACKOFF_MAX_S = 60;

export type RateDecision =
	{ allowed: true } | { allowed: false; retryAfterS: number };

/**
 * 5 wrong passwords per source address per 15 minutes, plus a global back-off: from the 10th wrong password in 15
 * minutes every request waits 1 s after the last failure, then 2 s, 4 s ... up to 60 s. Only `wrong` answers count.
 */
export function createRateLimiter(now: () => number = Date.now) {
	let failures: { at: number; ip: string }[] = [];
	const prune = () => {
		const cutoff = now() - RATE_WINDOW_MS;
		failures = failures.filter((f) => f.at > cutoff);
	};
	return {
		check(ip: string): RateDecision {
			prune();
			const t = now();
			const mine = failures.filter((f) => f.ip === ip);
			if (mine.length >= RATE_MAX_PER_IP) {
				const first = mine[0] as { at: number };
				return {
					allowed: false,
					retryAfterS: Math.max(
						1,
						Math.ceil((first.at + RATE_WINDOW_MS - t) / 1000),
					),
				};
			}
			if (failures.length >= BACKOFF_AFTER) {
				const delayS = Math.min(
					BACKOFF_MAX_S,
					2 ** (failures.length - BACKOFF_AFTER),
				);
				const last = failures[failures.length - 1] as { at: number };
				const waitMs = last.at + delayS * 1000 - t;
				if (waitMs > 0)
					return {
						allowed: false,
						retryAfterS: Math.max(1, Math.ceil(waitMs / 1000)),
					};
			}
			return { allowed: true };
		},
		fail(ip: string): void {
			prune();
			failures.push({ at: now(), ip });
		},
		/** For tests. */
		size: () => failures.length,
	};
}
