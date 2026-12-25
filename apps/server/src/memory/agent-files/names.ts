// What a file of "Agent files" may be called: one plain name in the folder, nothing that leaves it or hides.

const MAX_CHARS = 200;
/** Leaves room for the time the trash puts in front of a name. */
const MAX_BYTES = 200;
// controls, formats (which can turn a name around), line separators
const UNSEEN = /[\p{C}\p{Zl}\p{Zp}]/u;

export function agentFileName(name: string): string | null {
	if (
		name === "" ||
		name.length > MAX_CHARS ||
		Buffer.byteLength(name, "utf8") > MAX_BYTES ||
		name.startsWith(".") ||
		name !== name.trim() ||
		/[/\\]/.test(name) ||
		UNSEEN.test(name)
	)
		return null;
	return name;
}
