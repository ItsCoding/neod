// The language of a piece, from its text alone, as a search would have to find it: German, English, code or unclear. Code is
// told by how its lines end and begin and by its signs; German and English by their most common small words. As measured
// (scripts/memory-bench/lib/language.mjs).

export type Lang = "de" | "en" | "code" | "unclear";

const words = (list: string) => new Set(list.split(" "));
// Without the words both languages have (in, an, was, man, so).
const GERMAN = words(
	"der die das und ist nicht mit für auf ein eine einen einem einer zu den von sich auch wird werden sind oder als bei wie dass kann aus nach im am dem des ich sie er es hat nur noch wenn über",
);
const ENGLISH = words(
	"the and is are of to for with this that be not you can or it as by on if when from which will have has its your we only but",
);
/** A line as programs write them: it ends a statement or a block, or begins with a comment or a keyword. */
const CODE_LINE =
	/([;{}]|\*\/)\s*$|^\s*(\/\/|\/\*|\*\s|#(include|define|if|endif|ifdef|ifndef)\b|(import|export|const|let|static|struct|function|return)\b.*[=({;*]|if \(|for \()/;

export function detectLanguage(text: string): Lang {
	const lines = text.split("\n").filter((line) => line.trim() !== "");
	if (lines.length === 0) return "unclear";
	const coded =
		lines.filter((line) => CODE_LINE.test(line)).length / lines.length;
	if (coded >= 0.5) return "code";

	const tokens = text.toLowerCase().match(/\p{L}+/gu) ?? [];
	const share = (set: Set<string>) =>
		tokens.length === 0
			? 0
			: tokens.filter((word) => set.has(word)).length / tokens.length;
	const german = share(GERMAN);
	const english = share(ENGLISH);
	if (german >= 0.1 && german > english) return "de";
	if (english >= 0.12 && english > german) return "en";

	const signs = (text.match(/[{}()[\];=<>&|_]/g)?.length ?? 0) / text.length;
	return coded >= 0.2 || signs >= 0.04 ? "code" : "unclear";
}
