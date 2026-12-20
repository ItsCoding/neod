/**
 * The items ticked in a folder's list (several at once), apart from the one row that has the keyboard focus. Names are the
 * keys: they are unique in a folder. `anchor` is where a shift-click range starts.
 */
export interface Checked {
	names: ReadonlySet<string>;
	anchor: string | null;
}

export const NOTHING: Checked = { names: new Set(), anchor: null };

export function toggle(checked: Checked, name: string): Checked {
	const names = new Set(checked.names);
	if (!names.delete(name)) names.add(name);
	return { names, anchor: name };
}

/**
 * Ticks the rows from the anchor to `to` (both ends included, in the order shown). `keep` adds them to what was ticked,
 * otherwise only the range stays ticked. Without an anchor the range starts at the first row.
 */
export function range(
	checked: Checked,
	order: readonly string[],
	to: string,
	keep: boolean,
): Checked {
	const end = order.indexOf(to);
	if (end < 0) return checked;
	const from = checked.anchor === null ? 0 : order.indexOf(checked.anchor);
	const start = Math.max(from, 0);
	const [low, high] = start <= end ? [start, end] : [end, start];
	const names = new Set(keep ? checked.names : []);
	for (const name of order.slice(low, high + 1)) names.add(name);
	return { names, anchor: checked.anchor ?? order[0] ?? null };
}

export function selectAll(order: readonly string[]): Checked {
	return { names: new Set(order), anchor: order[0] ?? null };
}

/** Takes away what is no longer in the list (it was deleted, renamed or moved away). The same object when nothing goes. */
export function prune(checked: Checked, order: readonly string[]): Checked {
	if (checked.names.size === 0) return checked;
	const present = new Set(order);
	const kept = [...checked.names].filter((name) => present.has(name));
	if (kept.length === checked.names.size) return checked;
	return {
		names: new Set(kept),
		anchor:
			checked.anchor !== null && present.has(checked.anchor)
				? checked.anchor
				: null,
	};
}

export interface ClickKeys {
	shift: boolean;
	/** Ctrl, or Command on a Mac. */
	toggle: boolean;
}

/**
 * What a click on a row does to the ticks: shift ticks a range, ctrl or command flips the row, a plain click leaves them
 * alone (it only moves the focus), except in select mode, where a plain click flips the row too.
 */
export function clickRow(
	checked: Checked,
	order: readonly string[],
	name: string,
	keys: ClickKeys,
	selectMode: boolean,
): Checked | null {
	if (keys.shift) return range(checked, order, name, keys.toggle);
	if (keys.toggle || selectMode) return toggle(checked, name);
	return null;
}
