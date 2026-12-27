// The values a sentence names: numbers and versions, paths, and names in code marks. Two sentences that name other ones
// do not say the same, however close they read. No word of any language is looked at.

interface Values {
	numbers: string;
	paths: string;
	marked: string;
}

const NUMBER = /\d+(?:[.:,]\d+)*/g;
const MARKED = /`([^`]+)`/g;
/** A word with a slash that stands between two names, or at the start of one. */
const PATH =
	/(?:~|\.{1,2})?(?:\/[\p{L}\p{N}_.-]+)+|[\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+)+/gu;

const setOf = (found: Iterable<string>) =>
	[...new Set(found)].sort().join("\n");

function valuesOf(text: string): Values {
	const marked = [...text.matchAll(MARKED)].map((m) => m[1] as string);
	const rest = text.replace(MARKED, " ");
	const paths = rest.match(PATH) ?? [];
	return {
		numbers: setOf(
			(rest.replace(PATH, " ").match(NUMBER) ?? []).map((n) =>
				n.replace(/(^|[.:,])0+(?=\d)/g, "$1"),
			),
		),
		paths: setOf(paths.map((p) => p.replace(/[.]+$/, ""))),
		marked: setOf(marked),
	};
}

const KINDS = ["numbers", "paths", "marked"] as const;

/** Whether the two name different values, or one names a value the other does not: they are never joined. */
export function valuesDiffer(a: string, b: string): boolean {
	const [one, other] = [valuesOf(a), valuesOf(b)];
	return KINDS.some((kind) => one[kind] !== other[kind]);
}

/** Whether both name a value of one kind, and not the same one: one of the two is the newer state of the other. */
export function valuesChanged(a: string, b: string): boolean {
	const [one, other] = [valuesOf(a), valuesOf(b)];
	return KINDS.some(
		(kind) =>
			one[kind] !== "" && other[kind] !== "" && one[kind] !== other[kind],
	);
}
