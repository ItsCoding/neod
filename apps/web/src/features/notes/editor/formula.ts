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
/**
 * How deeply a formula may nest. Each fraction, root or line above is a table of its own in what KaTeX makes, and the
 * browser's work doubles with every one inside another: a few hundred take the whole tab down.
 */
const MAX_NESTED = 30;
/** Elements inside each other in the drawing, whatever they are. */
const MAX_ELEMENTS_DEEP = 600;
const TOO_DEEP = "The formula is nested too deeply to be drawn.";

/** Braces, `\left` and environments that are open at once, read from the text. */
function nestedInText(tex: string): boolean {
	let open = 0;
	for (const [sign] of tex.matchAll(
		/\\(?:left|right|begin|end)(?![a-zA-Z])|\\.|[{}]/g,
	)) {
		if (sign === "{" || sign === "\\left" || sign === "\\begin") open++;
		else if (sign === "}" || sign === "\\right" || sign === "\\end") open--;
		if (open > MAX_NESTED) return true;
	}
	return false;
}

/** What the text does not show (macros, commands without braces), read from what KaTeX made. Not on the page yet. */
function nestedInDrawing(made: Element): boolean {
	const look: [Element, number, number][] = [[made, 0, 0]];
	for (let next = look.pop(); next; next = look.pop()) {
		const [element, deep, tables] = next;
		const inTables = tables + (element.classList.contains("vlist-t") ? 1 : 0);
		if (inTables > MAX_NESTED || deep > MAX_ELEMENTS_DEEP) return true;
		for (const child of element.children)
			look.push([child, deep + 1, inTables]);
	}
	return false;
}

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
	if (nestedInText(tex)) return fail(TOO_DEEP);
	const loaded = await load().catch(() => null);
	if (!loaded) return fail(NOT_LOADED);
	try {
		const { katex } = loaded;
		const made = document.createElement("span");
		katex.render(tex, made, {
			displayMode: display,
			throwOnError: true,
			trust: false,
			strict: "ignore",
			maxSize: MAX_SIZE,
			maxExpand: MAX_EXPAND,
		});
		if (nestedInDrawing(made)) return fail(TOO_DEEP);
		target.replaceChildren(...made.childNodes);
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
