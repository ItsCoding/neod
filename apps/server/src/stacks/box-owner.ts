import { existsSync, lstatSync, readdirSync, type Stats } from "node:fs";
import { join } from "node:path";
import { StackId, StackName } from "@neo/shared";
import { z } from "zod";
import { readTextOrNull, writeFileAtomic } from "./compose-file.js";
import type { StackLayout, StackRoots } from "./layout.js";

// Whose files a stack's folders on another box are (invariant I5). The apply writes the owner file once, before it makes the
// project folder; whatever starts, stops or removes something of a stack there looks at it first.

export const OWNER_FILE = "owner.json";
export const StackOwner = z.object({
	stackId: StackId,
	name: StackName,
	/** This box's id on box 1, and a hash of box 1's machine id. */
	box: z.string().max(64),
	createdBy: z.string().max(128),
});
export type StackOwner = z.infer<typeof StackOwner>;

function jsonOrNull(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/** The owner file of a stack: absent, there but not readable as one, or its content. */
export function readOwner(
	layout: StackLayout,
): "missing" | "damaged" | StackOwner {
	const text = readTextOrNull(join(layout.neoDir, OWNER_FILE));
	if (text === null) return "missing";
	const parsed = StackOwner.safeParse(jsonOrNull(text));
	return parsed.success ? parsed.data : "damaged";
}

/** Every stack id whose owner file names `name`. */
export function ownersOfName(state: string, name: string): string[] {
	let ids: string[] = [];
	try {
		ids = readdirSync(state);
	} catch {
		return [];
	}
	const out: string[] = [];
	for (const id of ids) {
		const text = readTextOrNull(join(state, id, OWNER_FILE));
		if (text === null) continue;
		// a torn owner file names nobody
		const owner = StackOwner.safeParse(jsonOrNull(text));
		if (owner.success && owner.data.name === name) out.push(owner.data.stackId);
	}
	return out;
}

/** The stack id that owns the files of `name` on this box, or null. */
export const ownerOfName = (state: string, name: string): string | null =>
	ownersOfName(state, name)[0] ?? null;

/** What `lstat` says of a path, or null when nothing is there. A link is a link, whatever it points to. */
export function entryAt(path: string): Stats | null {
	try {
		return lstatSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

const otherText = (name: string): string =>
	`The files of an app named ${name} on this box belong to another app; neod leaves them alone`;

export const damagedText = (layout: StackLayout, name: string): string =>
	`${join(layout.neoDir, OWNER_FILE)} is damaged, so neod leaves the files of ${name} alone. Move it and ${layout.projectDir} away, deploy the app once more, then delete it or go on using it`;

/**
 * Throws unless the folders of the stack on this box are what its owner file says they are; false when there is no owner
 * file at all. Another app's files, another app of this name and a damaged file all throw.
 */
export function assertOwner(
	roots: StackRoots,
	layout: StackLayout,
	stack: { id: string; name: string },
): boolean {
	if (ownersOfName(roots.state, stack.name).some((id) => id !== stack.id))
		throw new Error(otherText(stack.name));
	const owner = readOwner(layout);
	if (owner === "missing") return false;
	if (owner === "damaged")
		// whose files these are cannot be told any more: nothing is taken over and nothing replaced
		throw new Error(damagedText(layout, stack.name));
	if (owner.stackId !== stack.id || owner.name !== stack.name)
		throw new Error(otherText(stack.name));
	return true;
}

/**
 * I5: the owner file of a stack is written once, at its first apply, and never replaced. A folder or files of another app's
 * name stay as they are and the apply is refused.
 */
export function claimOwner(
	roots: StackRoots,
	layout: StackLayout,
	owner: StackOwner,
): void {
	if (assertOwner(roots, layout, { id: owner.stackId, name: owner.name }))
		return;
	if (existsSync(layout.projectDir))
		throw new Error(
			`The folder ${layout.projectDir} is already on this box and is not this app's; neod leaves it alone`,
		);
	// whole or not there, also after a power cut
	writeFileAtomic(join(layout.neoDir, OWNER_FILE), JSON.stringify(owner), {
		mode: 0o600,
		durable: true,
	});
}
