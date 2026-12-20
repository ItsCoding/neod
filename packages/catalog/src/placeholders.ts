// Whether a template's value is a placeholder the owner is meant to replace (`YOUR_TOKEN_HERE`, `changeme`, `<api key>`). The
// text comes from a catalog, so nothing here is a pattern built from it: every check is an anchored comparison or a
// prefix/suffix test, and the whole value is read a constant number of times.

const SEPARATOR = new Set(["-", "_", " "]);
/** `your-password`, `your_api_key`, ...: the words after `your` that name something the owner has to supply. */
const YOUR_WORDS = [
	"password",
	"secret",
	"token",
	"key",
	"email",
	"domain",
	"api",
];
const EXACT = new Set(["todo", "fixme", "example", "example.com"]);

/** How long `word.?me` is at the start of `text` (`change`, `me`, and at most one character between); 0 when it is not there. */
function wordMe(text: string, word: string): number {
	if (!text.startsWith(word)) return 0;
	if (text.startsWith("me", word.length)) return word.length + 2;
	return text.startsWith("me", word.length + 1) ? word.length + 3 : 0;
}

/** The text of `text` without the `!` at its ends (`!changeme!`). */
function withoutBangs(text: string): string {
	let start = 0;
	let end = text.length;
	while (start < end && text.charAt(start) === "!") start++;
	while (end > start && text.charAt(end - 1) === "!") end--;
	return text.slice(start, end);
}

/** `your` then at most one separator, then a word of `YOUR_WORDS` (`api` stands for `api key`, `api_key`). */
function yourWord(text: string): boolean {
	if (!text.startsWith("your")) return false;
	const from = SEPARATOR.has(text.charAt(4)) ? 5 : 4;
	return YOUR_WORDS.some((word) => text.startsWith(word, from));
}

/** `insert-... here`, `put_... here`: the verb, one separator, anything, `here`. */
function verbHere(text: string, verb: string): boolean {
	return (
		text.length > verb.length + 4 &&
		text.startsWith(verb) &&
		SEPARATOR.has(text.charAt(verb.length)) &&
		text.endsWith("here")
	);
}

/** `xxx`, `xxxxxxxx`: three or more `x` and nothing else. */
function allX(text: string): boolean {
	if (text.length < 3) return false;
	for (let i = 0; i < text.length; i++)
		if (text.charAt(i) !== "x") return false;
	return true;
}

export function isPlaceholder(value: string): boolean {
	const text = value.trim().toLowerCase();
	if (text === "") return false;
	if (EXACT.has(text) || text.endsWith("@example.com")) return true;
	// `<your token>`
	if (text.length > 2 && text.startsWith("<") && text.endsWith(">"))
		return true;
	// `YOUR_..._HERE`, `your-...-here`
	if (
		text.length > 8 &&
		text.startsWith("your") &&
		SEPARATOR.has(text.charAt(4)) &&
		text.endsWith("here")
	)
		return true;
	if (yourWord(text)) return true;
	// `changeme`, `replace-me`, `!changeme!`: the whole value, with at most one character between the words
	const bare = withoutBangs(text);
	for (const word of ["change", "replace"]) {
		const size = wordMe(bare, word);
		if (size > 0 && size === bare.length) return true;
	}
	// `pls-changeme...`, `pls-change-me...`
	if (text.startsWith("pls-") && wordMe(text.slice(4), "change") > 0)
		return true;
	return verbHere(text, "insert") || verbHere(text, "put") || allX(text);
}
