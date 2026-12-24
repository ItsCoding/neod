import {
	CROSS_SIDE_MESSAGE,
	FROZEN_MESSAGE,
	NO_COPY_MESSAGE,
	pinnedMessage,
	SAME_MACHINE_MESSAGE,
	SELF_MESSAGE,
} from "./bulk";
import { hasControlChars, isWithin, joinPath } from "./paths";

/** The type a drag of rows carries: it never looks like files from outside the page. */
export const MOVE_TYPE = "application/x-neo-files-move";
/** A folder dragged out of the tree: it can go to Favorites, and moves nothing. */
export const FOLDER_TYPE = "application/x-neo-files-folder";
/** A favorite dragged within Favorites; its data is the folder's path. */
export const FAVORITE_TYPE = "application/x-neo-files-favorite";

/**
 * Tells this page's drags from anyone else's. A drag type set with `setData` can be read by a drop target on another origin
 * (and set by a page that wants to move a file of the host), so a payload that does not carry this token, made once per page
 * load from the browser's random numbers (`getRandomValues` also works on a page served over plain http), is not ours. All the
 * windows and panes of the desktop live in one page, so they share it.
 */
const PAGE_TOKEN = Array.from(
	crypto.getRandomValues(new Uint8Array(16)),
	(byte) => byte.toString(16).padStart(2, "0"),
).join("");

/**
 * What a drag of rows says about itself, so that any Files pane in any window can take the drop: whose files (`target` is
 * `dragTargetOf`: the machine's name, a saved server's mark, or "host"; `session` is how the server reaches that machine),
 * which folder and which names. "host" cannot
 * be a machine's name: `MachineName` and `ExistingMachineName` (`@neo/shared`, machines.ts) reserve it, so keep it reserved.
 */
export interface MovePayload {
	v: 1;
	target: string;
	session?: string;
	dir: string;
	names: string[];
}

export function encodeMove(payload: Omit<MovePayload, "v">): string {
	return JSON.stringify({ v: 1, page: PAGE_TOKEN, ...payload });
}

const goodName = (name: unknown): name is string =>
	typeof name === "string" &&
	name !== "" &&
	name !== "." &&
	name !== ".." &&
	!name.includes("/") &&
	!hasControlChars(name);

/**
 * A folder written the one plain way: absolute, no empty, `.` or `..` part, no slash at the end (but "/"). `isWithin` compares
 * paths as text, so a folder that is spelled another way would get past "a folder cannot go into itself".
 */
const isPlainFolder = (dir: string): boolean =>
	dir.startsWith("/") &&
	!hasControlChars(dir) &&
	(dir === "/" ||
		dir
			.slice(1)
			.split("/")
			.every((part) => part !== "" && part !== "." && part !== ".."));

/** The payload of a drag of this page, or null for anything else (another page's drag, an older shape, bad data): such a drop is ignored. */
export function decodeMove(text: string): MovePayload | null {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return null;
	const { v, page, target, session, dir, names } = value as Record<
		string,
		unknown
	>;
	if (v !== 1 || page !== PAGE_TOKEN) return null;
	if (typeof target !== "string" || target === "") return null;
	if (session !== undefined && typeof session !== "string") return null;
	if (typeof dir !== "string" || !isPlainFolder(dir)) return null;
	if (!Array.isArray(names) || names.length === 0 || !names.every(goodName))
		return null;
	return {
		v: 1,
		target,
		...(session === undefined ? {} : { session }),
		dir,
		names,
	};
}

/**
 * The drag of rows that is going on in this page, noted by the pane it started in: while the pointer is over a folder row the
 * data cannot be read yet, but this can say that the row is one of the dragged ones, and the pane that started the drag knows
 * its ticks are the ones to clear. Cleared when the drag ends or is dropped.
 */
let started: {
	pane: string;
	dir: string;
	names: readonly string[];
	/** The dragged folders of this server, by path: what Favorites takes (none of a machine or a saved server). */
	folders?: readonly string[];
} | null = null;
export const startDrag = (drag: NonNullable<typeof started>) => {
	started = drag;
};
export const endDrag = () => {
	started = null;
};
export const dragStarted = () => started;

export type DropDecision =
	| { kind: "move" | "copy" }
	| { kind: "refuse"; message: string }
	| { kind: "nothing" };

/**
 * What a drop of `payload` onto the folder `to` of a pane on `toTarget` does. The order matters: a pane that cannot change
 * says so first, and the folder-into-itself check comes last because it only matters for a drop that would otherwise work.
 */
export function decideDrop(input: {
	payload: MovePayload;
	to: string;
	toTarget: string;
	altKey: boolean;
	readOnly: boolean;
	/** What a read-only pane says (it depends on why it is read-only). */
	readOnlyMessage?: string;
	sideOf: (path: string) => string;
	pinned: (path: string) => boolean;
	/** False where nothing can be copied. */
	canCopy?: boolean;
}): DropDecision {
	const { payload, to } = input;
	if (input.readOnly)
		return {
			kind: "refuse",
			message: input.readOnlyMessage ?? FROZEN_MESSAGE,
		};
	if (payload.target !== input.toTarget)
		return { kind: "refuse", message: SAME_MACHINE_MESSAGE };
	if (input.sideOf(payload.dir) !== input.sideOf(to))
		return { kind: "refuse", message: CROSS_SIDE_MESSAGE };
	const held = payload.names.find((name) =>
		input.pinned(joinPath(payload.dir, name)),
	);
	if (held !== undefined)
		return { kind: "refuse", message: pinnedMessage(held) };
	if (to === payload.dir && !input.altKey) return { kind: "nothing" };
	if (input.altKey && input.canCopy === false)
		return { kind: "refuse", message: NO_COPY_MESSAGE };
	// A folder cannot go into itself or below itself (a copy into itself would never end).
	if (payload.names.some((name) => isWithin(to, joinPath(payload.dir, name))))
		return { kind: "refuse", message: SELF_MESSAGE };
	return { kind: input.altKey ? "copy" : "move" };
}
