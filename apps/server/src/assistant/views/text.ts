/**
 * The lines of a text; a last line break ends the last line and makes no line of its own, and the carriage return of a
 * Windows line end is no part of a line.
 */
export function linesOf(text: string): string[] {
	const lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

/** The lines inside a block of Memory (`fencedMemory`): its frame and its notice are for the model. Other texts as they are. */
export function unfenced(text: string): string[] {
	const lines = linesOf(text);
	const open = lines.findIndex((line) => line.startsWith("<neod-memory "));
	if (open < 0) return lines;
	const close = lines.lastIndexOf("</neod-memory>");
	return [
		...lines.slice(0, open),
		...lines.slice(open + 2, close < 0 ? lines.length : close),
		...(close < 0 ? [] : lines.slice(close + 1)),
	];
}

/** The lines between a pair of markers `<kind-…>` of the shared folder, and the sentences around them. */
export function marked(
	text: string,
	kind: "agent-file" | "agent-files",
): { inside: string[]; around: string[] } | undefined {
	const lines = linesOf(text);
	const tag = new RegExp(`^<(${kind}-[0-9a-f]+)>$`);
	const open = lines.findIndex((line) => tag.test(line));
	if (open < 0) return undefined;
	const close = lines.lastIndexOf(`</${lines[open]?.slice(1)}`);
	if (close < open) return undefined;
	return {
		inside: lines.slice(open + 1, close),
		around: [...lines.slice(0, open), ...lines.slice(close + 1)],
	};
}

export const noted = (notes: string[]): { notes?: string[] } =>
	notes.length > 0 ? { notes } : {};
