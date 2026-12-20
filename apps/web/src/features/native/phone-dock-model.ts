/**
 * The phone's dock (native UI spec 7.7). Pinned apps keep their slots, first; the other slots show the most recently used
 * apps, then the seed; "All apps" is always the last button. Pure.
 */
import {
	type AppRef,
	PHONE_DOCK_MAX_SLOTS,
	PHONE_DOCK_MIN_SLOTS,
} from "@neo/shared";

export { PHONE_DOCK_MAX_SLOTS, PHONE_DOCK_MIN_SLOTS };

/** A fresh dock pins the Assistant. */
export const PHONE_DOCK_DEFAULT_PINS: readonly AppRef[] = ["builtin:assistant"];
/** What fills the slots nobody pinned and nothing was used for yet. */
export const PHONE_DOCK_SEED: readonly AppRef[] = [
	"builtin:machines",
	"builtin:docker",
	"builtin:terminal",
	"builtin:home",
];

export type PhoneDockSlot = { ref: AppRef; pinned: boolean };

/** Auto: how many app slots fit beside All apps at this width. clamp(floor(width / 88) - 1, 4, 10): 4 on every portrait phone. */
export function defaultPhoneSlots(width: number): number {
	const fit = Math.floor(width / 88) - 1;
	return Math.min(PHONE_DOCK_MAX_SLOTS, Math.max(4, fit));
}

/** The slot count of the owner's choice: a number as it is, "auto" by the shell's width. */
export function resolveSlots(pref: "auto" | number, width: number): number {
	return pref === "auto" ? defaultPhoneSlots(width) : pref;
}

export function phoneDockSlots(input: {
	slots: number;
	pins: readonly AppRef[];
	recents: readonly AppRef[];
	available: readonly AppRef[];
}): PhoneDockSlot[] {
	const { slots, pins, recents, available } = input;
	const can = new Set(available);
	const out: PhoneDockSlot[] = [];
	const shown = new Set<AppRef>();
	// Only the first `slots - 1` pins show when the slot count was lowered; the rest stay stored (and out of the fillers).
	for (const ref of pins.slice(0, Math.max(0, slots - 1))) {
		if (!can.has(ref) || shown.has(ref)) continue;
		out.push({ ref, pinned: true });
		shown.add(ref);
	}
	const pinned = new Set(pins);
	// Then the apps used last, the seed, and (so the owner's slot count is always true) whatever else the host has.
	for (const ref of [...recents, ...PHONE_DOCK_SEED, ...available]) {
		if (out.length >= slots) break;
		if (!can.has(ref) || shown.has(ref) || pinned.has(ref)) continue;
		out.push({ ref, pinned: false });
		shown.add(ref);
	}
	return out;
}

/** Q10: at most slots - 1 pins, so one slot always shows a recent app. */
export function togglePin(
	pins: readonly AppRef[],
	ref: AppRef,
	slots: number,
): { pins: AppRef[]; refused: "limit" | null } {
	if (pins.includes(ref))
		return { pins: pins.filter((pin) => pin !== ref), refused: null };
	if (pins.length >= slots - 1) return { pins: [...pins], refused: "limit" };
	return { pins: [...pins, ref], refused: null };
}
