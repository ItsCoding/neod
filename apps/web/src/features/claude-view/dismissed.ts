// What the owner dismissed from the "needs you" banner, per terminal session, on this device only. A key is `${need.id}@${need.since}`:
// the same need shows again when it comes back with a new `since`. Storage may be blocked or full: nothing here throws.

const MAX_KEYS = 50;
const keyOf = (terminalId: string) => `neo.claude.dismissed.${terminalId}`;

function load(terminalId: string): string[] {
	try {
		const raw = globalThis.localStorage?.getItem(keyOf(terminalId));
		if (!raw) return [];
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed)
			? parsed
					.filter((v): v is string => typeof v === "string")
					.slice(-MAX_KEYS)
			: [];
	} catch {
		return [];
	}
}

export function readDismissed(terminalId: string): Set<string> {
	return new Set(load(terminalId));
}

export function dismiss(terminalId: string, key: string): void {
	try {
		const kept = load(terminalId).filter((k) => k !== key);
		kept.push(key);
		globalThis.localStorage?.setItem(
			keyOf(terminalId),
			JSON.stringify(kept.slice(-MAX_KEYS)),
		);
	} catch {
		// the notice shows again after a reload; that is all
	}
}
