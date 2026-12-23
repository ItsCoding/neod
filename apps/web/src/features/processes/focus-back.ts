/**
 * Where the keyboard focus goes when the details close: the row they belong to, and when that one is gone, the nearest
 * one that stays. Read from the list as it is drawn, so the table, the cards and the parts to come share it.
 */

/** The row's own control: a card is one, a table row has one. The kernel's rows have none. */
const control = (row: HTMLElement): HTMLElement | null =>
	row.matches("button")
		? row
		: row.querySelector<HTMLElement>("button.prc-open");

/** A row that ended or left the list goes away with the hold, and would take the focus with it. */
const stays = (row: HTMLElement) =>
	!row.dataset.ended && !row.dataset.unlisted && control(row) !== null;

export const rowsOf = (root: Element): HTMLElement[] => [
	...root.querySelectorAll<HTMLElement>("[data-row]"),
];

/** `at`: the place the row had when the details were opened, for when it is not there at all. */
export function focusBack(root: HTMLElement, id: string, at: number): void {
	const rows = rowsOf(root);
	let from = rows.findIndex((row) => row.dataset.row === id);
	if (from < 0) from = Math.max(0, Math.min(at, rows.length - 1));
	for (let away = 0; away < rows.length; away++)
		for (const row of [rows[from + away], rows[from - away]])
			if (row && stays(row)) {
				control(row)?.focus();
				return;
			}
	// no list to go to: the search field, or whatever the tab still has
	(
		root.querySelector<HTMLElement>(".prc-search input") ??
		root.querySelector<HTMLElement>("button")
	)?.focus();
}
