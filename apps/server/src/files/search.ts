// The small pattern matchers of the `grep` op of the file helper. Node modules only (see protocol.ts): this is sent to machines
// with the rest of the helper.

/** What the helper accepts: a pattern or a glob is a short text, and a glob has few wildcards (the matcher backtracks). */
export const GLOB_MAX_CHARS = 200;
export const GLOB_MAX_WILDCARDS = 10;

const SPECIAL = /[\\^$.*+?()[\]{}|/]/;
const literalChar = (char: string) => (SPECIAL.test(char) ? `\\${char}` : char);

/**
 * A glob as a regular expression for a path with `/` between its names. `*` is any run of characters inside one name, `**` any
 * run of characters (a `**` followed by `/` may also be nothing), `?` one character inside a name, `{a,b}` one of the
 * alternatives (they may hold the other wildcards, but not another `{}`). Every other character stands for itself.
 */
export function globToRegExp(glob: string): RegExp {
	if (glob === "" || glob.length > GLOB_MAX_CHARS) {
		throw new Error("The glob is empty or too long");
	}
	let wildcards = 0;
	let braces = 0;
	let out = "";
	for (let i = 0; i < glob.length; i++) {
		const char = glob.charAt(i);
		if (char === "*") {
			wildcards += 1;
			if (glob.charAt(i + 1) === "*") {
				i += 1;
				if (glob.charAt(i + 1) === "/") {
					i += 1;
					out += "(?:.*/)?";
				} else {
					out += ".*";
				}
			} else {
				out += "[^/]*";
			}
		} else if (char === "?") {
			wildcards += 1;
			out += "[^/]";
		} else if (char === "{") {
			if (braces > 0) throw new Error("The glob has a { inside a { }");
			braces += 1;
			out += "(?:";
		} else if (char === "}" && braces > 0) {
			braces -= 1;
			out += ")";
		} else if (char === "," && braces > 0) {
			out += "|";
		} else {
			out += literalChar(char);
		}
	}
	if (braces > 0) throw new Error("The glob has a { without a }");
	if (wildcards > GLOB_MAX_WILDCARDS) {
		throw new Error("The glob has too many wildcards");
	}
	return new RegExp(`^${out}$`, "u");
}
