// A date in a line. Its text is the day as it was chosen, "2027-02-15": no time and no time zone, so it never moves.

import { KEYS, type Path, type SlateEditor, type TElement } from "platejs";
import type { PlateEditor } from "platejs/react";
import { makeRoom } from "@/features/notes/editor/room";
import { formatPlainDay } from "@/lib/format";
import { asOwnStep } from "./undo-step";

const MONTHS = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
];

/** The parts of a day that is one, else null. */
function parts(day: string) {
	const found = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
	if (!found) return null;
	const [year, month, date] = found.slice(1).map(Number) as [
		number,
		number,
		number,
	];
	const made = new Date(Date.UTC(year, month - 1, date));
	return made.getUTCMonth() === month - 1 && made.getUTCDate() === date
		? { year, month, date }
		: null;
}

/**
 * "15 Feb", with the year when it is not `thisYear`, whatever form the owner chose: for a text that is stored (the title
 * of an entry made from a line). Text that is no day stays as it is.
 */
export function dayAsStored(day: string, thisYear = new Date().getFullYear()) {
	const is = parts(day);
	if (!is) return day;
	const short = `${is.date} ${MONTHS[is.month - 1]?.slice(0, 3)}`;
	return is.year === thisYear ? short : `${short} ${is.year}`;
}

/** A date chip's words: `dayAsStored` in the owner's date form. */
export function formatDay(day: string, thisYear = new Date().getFullYear()) {
	const is = parts(day);
	if (!is) return day;
	return formatPlainDay(
		day,
		{
			day: "numeric",
			month: "short",
			...(is.year === thisYear ? {} : { year: "numeric" }),
		},
		() => dayAsStored(day, thisYear),
	);
}

/** "15 February 2027", for a screen reader. */
export function fullDay(day: string) {
	const is = parts(day);
	return is
		? formatPlainDay(
				day,
				{ day: "numeric", month: "long", year: "numeric" },
				() => `${is.date} ${MONTHS[is.month - 1]} ${is.year}`,
			)
		: day;
}

export const isDay = (day: string) => parts(day) !== null;

/** Today where this device is. */
export function today() {
	const now = new Date();
	const two = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

/** Puts a chip with today's day at the cursor; the cursor goes on after it. */
export function insertDate(editor: SlateEditor) {
	makeRoom(editor, "inline");
	editor.tf.insertNodes(
		{
			type: KEYS.date,
			neoInline: true,
			neoVoid: true,
			children: [{ text: today() }],
		} as TElement,
		{ select: true },
	);
	editor.tf.move({ unit: "offset" });
}

/**
 * Another day for the date at `at`: a new element in its place. The letters of two days merged would be a third day that
 * nobody chose; two devices that change one date at once leave two chips instead.
 */
export function setDay(editor: PlateEditor, at: Path, day: string) {
	asOwnStep(editor, () => {
		const [now] = editor.api.node<TElement>(at) ?? [];
		if (!now) return;
		const { children: _, ...marks } = now;
		editor.tf.removeNodes({ at, voids: true });
		editor.tf.insertNodes({ ...marks, children: [{ text: day }] } as TElement, {
			at,
		});
	});
}
