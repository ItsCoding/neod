import type { Spoken } from "./index.js";

/** What a person is told of a job that the call stopped looking at. */
export const GOES_ON = "It goes on in the background.";

/** A value the view may quote: one the result's text has too, so the view holds nothing the text did not. */
export const quoted = (
	text: string,
	value: string | undefined,
): string | undefined =>
	value !== undefined && value !== "" && text.includes(value)
		? value
		: undefined;

/** The part of a change's or a job's view that is for a person. */
export function spoken(
	text: string,
	facts: Spoken,
	left: string[] = [],
): Spoken {
	const said = [...(facts.said ?? []), ...left];
	const warnings = (facts.warnings ?? []).filter(
		(warning) => quoted(text, warning) !== undefined,
	);
	const stack = quoted(text, facts.stack);
	return {
		...(said.length > 0 && { said }),
		...(warnings.length > 0 && { warnings }),
		...(stack !== undefined && { stack }),
	};
}
