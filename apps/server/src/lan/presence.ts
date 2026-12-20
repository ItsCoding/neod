// Who is online. A pure step: the state of the last round and what a round saw give the new state and the changes to write.

/** Rounds without a sighting after which a swept device turns offline. */
export const OFFLINE_AFTER_MISSES = 2;
/** With the sweep off: no complete ARP entry and no Traffic sighting for this long turns a device offline. */
export const PASSIVE_OFFLINE_MS = 10 * 60_000;

export interface PresenceState {
	online: boolean;
	misses: number;
	lastSeen: number;
}

export interface PresenceRound {
	at: number;
	/** MACs with a complete ARP entry in this round, or seen by Traffic in the last 5 minutes. */
	seen: Set<string>;
	/** A sweep round follows a sweep; a passive round only reads what the kernel and Traffic know. */
	kind: "sweep" | "passive";
}

export interface PresenceChange {
	mac: string;
	online: boolean;
	at: number;
}

/**
 * - Seen in any round: online, no misses.
 * - Sweep round, not seen: one more miss; two misses turn the device offline.
 * - Passive round, not seen: with the sweep on nothing changes (the table only lists what was talked to lately); with the
 *   sweep off the device turns offline after PASSIVE_OFFLINE_MS without a sighting.
 * A MAC seen for the first time enters the map here, online.
 *
 * ponytail: with the sweep off, a STALE ARP entry (the kernel keeps one for a gone device for a while) can hold a device online
 * until the kernel drops it; the 10 minutes only start when the entry is gone. A forged ARP reply does the same. Accepted.
 */
export function stepPresence(
	prev: Map<string, PresenceState>,
	round: PresenceRound,
	sweepOn: boolean,
): { next: Map<string, PresenceState>; changes: PresenceChange[] } {
	const next = new Map<string, PresenceState>();
	const changes: PresenceChange[] = [];
	for (const [mac, state] of prev) {
		if (round.seen.has(mac)) {
			next.set(mac, { online: true, misses: 0, lastSeen: round.at });
			if (!state.online) changes.push({ mac, online: true, at: round.at });
			continue;
		}
		let { online, misses } = state;
		if (round.kind === "sweep") {
			misses = Math.min(misses + 1, OFFLINE_AFTER_MISSES);
			if (online && misses >= OFFLINE_AFTER_MISSES) online = false;
		} else if (
			!sweepOn &&
			online &&
			round.at - state.lastSeen >= PASSIVE_OFFLINE_MS
		) {
			online = false;
		}
		next.set(mac, { online, misses, lastSeen: state.lastSeen });
		if (state.online && !online)
			changes.push({ mac, online: false, at: round.at });
	}
	for (const mac of round.seen) {
		if (next.has(mac)) continue;
		next.set(mac, { online: true, misses: 0, lastSeen: round.at });
		changes.push({ mac, online: true, at: round.at });
	}
	return { next, changes };
}
