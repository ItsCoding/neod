import { NeoError, WITHHELD } from "@neo/shared";

/**
 * Turns down a save that holds the stand-in of a value that was not given (`WITHHELD`), and names the fields. Nothing is
 * stored: the page was loaded where the value is not shown, and has to be loaded again.
 */
export function refuseWithheld(
	fields: ReadonlyArray<readonly [name: string, value: string | undefined]>,
): void {
	const named = fields
		.filter(([, value]) => value?.includes(WITHHELD))
		.map(([name]) => name);
	if (named.length > 0) throw notShown(named);
}

export const notShown = (named: readonly string[]): NeoError =>
	new NeoError(
		"INVALID",
		`Not saved: ${named.join(", ")} ${named.length === 1 ? "was" : "were"} not shown to this page. Reload it and save again.`,
	);
