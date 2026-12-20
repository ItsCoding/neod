/** Values every env file path has to carry: the golden file, the unit tests and the round trip through Compose. */
export const HOSTILE_VALUES: Record<string, string> = {
	PLAIN: "hello",
	EMPTY: "",
	QUOTE: "say \"hi\" and 'bye'",
	DOLLAR_HOME: "$HOME",
	BRACES: "${X}",
	DOUBLE_DOLLAR: "$$",
	DEFAULT_FORM: "${X:-fallback}",
	BACKSLASH: "back\\slash and trailing\\",
	NEWLINE: "line one\nline two",
	CRLF: "a\r\nb",
	TAB: "a\tb",
	HASH: "#not a comment # really",
	SPACES: "  padded value  ",
	UNICODE: "héllo ünï ✓ 日本語 😀",
	CONTROL: "bell\u0007 esc\u001b del\u007f",
	LINE_SEP: "a b",
	EQUALS: "a=b=c",
	SUBSHELL: "`echo hi` $(id) !! ; | &",
	LONG: "x".repeat(32768),
};
