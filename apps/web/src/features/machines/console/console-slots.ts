/**
 * How many consoles stay connected at once (desktop spec section 4): a noVNC stream decodes frames and holds a
 * socket, and ten of them would be too much for a browser tab. A console that finds no free slot opens disconnected
 * ("Connect"); connecting it on purpose takes the slot of the oldest one, which pauses in the background.
 */
export const MAX_CONNECTED_CONSOLES = 4;

type Slot = { key: symbol; evict: () => void };
const slots: Slot[] = [];

/** Takes a slot (or keeps the one it has). False when all are in use. `evict` pauses this console when it loses the slot. */
export function claimConsole(key: symbol, evict: () => void): boolean {
	const held = slots.find((slot) => slot.key === key);
	if (held) {
		held.evict = evict;
		return true;
	}
	if (slots.length >= MAX_CONNECTED_CONSOLES) return false;
	slots.push({ key, evict });
	return true;
}

/** Takes a slot, pausing the oldest connected console when none is free. */
export function claimConsoleEvicting(key: symbol, evict: () => void): void {
	if (claimConsole(key, evict)) return;
	const oldest = slots.shift();
	slots.push({ key, evict });
	oldest?.evict();
}

export function releaseConsole(key: symbol): void {
	const at = slots.findIndex((slot) => slot.key === key);
	if (at >= 0) slots.splice(at, 1);
}

/** For tests: forget every slot. */
export function resetConsoleSlots(): void {
	slots.length = 0;
}
