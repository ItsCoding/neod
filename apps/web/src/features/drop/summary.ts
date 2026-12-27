import { formatBytes } from "@/lib/format";
import type { Choice, Draft } from "./draft";
import { iconFor } from "./entry-model";
import type { Transfer } from "./transfers";

// What a card holds and what is happening to it, in words. The card, the line of one that waits behind it and the result
// say the same.

/** What the things on a card are called together. */
const nounOf = (kinds: string[]): string =>
	kinds.every((kind) => kind === "file")
		? "files"
		: kinds.every((kind) => kind === "text")
			? "texts"
			: kinds.every((kind) => kind === "folder")
				? "folders"
				: "items";

/** What the draft holds, in one line each: its name, its size and how far it is. */
export function summaryOf(draft: Draft, uploads: readonly Transfer[]) {
	const things = [
		...uploads.map((t) => ({
			name: t.name,
			size: t.total,
			kind: t.item?.kind ?? (t.folder ? "folder" : "file"),
			files: t.item?.fileCount,
		})),
		...draft.items.map((item) => ({
			name: item.name,
			size: item.size,
			kind: item.kind,
			files: item.fileCount,
		})),
	];
	const size = things.reduce((sum, thing) => sum + thing.size, 0);
	const [first] = things;
	const one = things.length === 1 ? first : undefined;
	const text = one?.kind === "text";
	const noun = nounOf(things.map((thing) => thing.kind));
	const inside =
		one?.files === undefined
			? ""
			: `${one.files} ${one.files === 1 ? "file" : "files"}, `;
	return {
		name: one ? one.name : `${things.length} ${noun}`,
		/** Each thing's name. */
		names: things.map((thing) => thing.name),
		noun,
		size: text ? "Text" : `${inside}${formatBytes(size)}`,
		icon: one ? iconFor(one.kind, one.name) : ("file-text" as const),
		text: things.some((thing) => thing.kind === "text"),
	};
}

/** Names in one line: the first three, and how many more there are. */
export const listed = (names: readonly string[]): string =>
	names.length > 3
		? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more`
		: names.join(", ");

export const percentOf = (uploads: readonly Transfer[]): number => {
	const total = uploads.reduce((sum, t) => sum + t.total, 0);
	const sent = uploads.reduce((sum, t) => sum + t.sent, 0);
	return total === 0 ? 0 : Math.min(100, Math.floor((sent / total) * 100));
};

/** What happens once everything is uploaded. */
export function doing(draft: Draft, choice: Choice): string {
	if (choice.who === "device") return `It goes to ${choice.name}`;
	if (choice.who === "room") return "The room is made";
	if (choice.who === "link") return "The link is made";
	return draft.items.length + draft.uploads.length === 1
		? "It is on all your devices"
		: "They are on all your devices";
}

/** What is happening right now. */
export function working(draft: Draft): string {
	if (draft.copied) {
		const { done, total } = draft.copied;
		const percent = total === 0 ? 0 : Math.floor((done / total) * 100);
		return `Copying for the link, ${percent} %.`;
	}
	if (draft.choice?.who === "room") return "Making the room";
	if (draft.choice?.who === "link") return "Making the link";
	return "Sending";
}
