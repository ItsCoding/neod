// Drawing a formula with KaTeX. The text comes from a page and may be hostile: nothing in it is trusted, its size and the
// number of macros it may expand are capped. With these limits the worst text of MAX_FORMULA characters takes well under a
// tenth of a second.

export const MAX_FORMULA = 2000;
/** Said in the place of a formula or diagram whose drawing part is not here and cannot be fetched. */
export const NOT_LOADED =
	"Not drawn: this part of neod has not been loaded on this device yet. It is drawn once the panel can be reached.";
/** The largest a command may make anything, in em. */
const MAX_SIZE = 10;
const MAX_EXPAND = 100;

export type FormulaResult = { ok: true } | { ok: false; reason: string };

// KaTeX, its stylesheet and its fonts are loaded when a page has a formula.
let library: Promise<typeof import("./formula-library")> | undefined;
const load = () => {
	library ??= import("./formula-library").catch((error: unknown) => {
		library = undefined;
		throw error;
	});
	return library;
};

/** Draws `tex` into `target`. On a fault `target` is left empty. */
export async function renderFormula(
	target: HTMLElement,
	tex: string,
	display: boolean,
): Promise<FormulaResult> {
	const fail = (reason: string): FormulaResult => {
		target.replaceChildren();
		return { ok: false, reason };
	};
	if (tex.length > MAX_FORMULA)
		return fail(`The formula is longer than ${MAX_FORMULA} characters.`);
	const loaded = await load().catch(() => null);
	if (!loaded) return fail(NOT_LOADED);
	try {
		const { katex } = loaded;
		katex.render(tex, target, {
			displayMode: display,
			throwOnError: true,
			trust: false,
			strict: "ignore",
			maxSize: MAX_SIZE,
			maxExpand: MAX_EXPAND,
		});
		return { ok: true };
	} catch (error) {
		const said = error instanceof Error ? error.message : "";
		return fail(
			said.startsWith("KaTeX parse error: ")
				? said.slice("KaTeX parse error: ".length, 200)
				: "The formula could not be drawn.",
		);
	}
}
