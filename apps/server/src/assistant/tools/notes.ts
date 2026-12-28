import { NoteId, type NoteNode, NoteTitle } from "@neo/shared";
import { slateNodesToInsertDelta } from "@slate-yjs/core";
import { z } from "zod";
import type { NotesAuthor, NotesService } from "../../notes/events.js";
import { createNoteContentSource } from "../../notes/readers.js";
import {
	type ToolCtx,
	ToolFailure,
	type ToolModule,
	type ToolResult,
} from "../registry.js";
import { slateBlocksOf, textOfSlate } from "./notes-text.js";
import { asOwner, checkpoint, isRecord } from "./owner-calls.js";

// The Notes tools (spec 5, A3c). Structure and tags go through the Notes router with the owner's session, like the Notes app;
// the text of a page goes through the live-edit layer of the sync socket (`NotesService.live`), so an open editor updates at
// once and the edit shows as "Assistant". Search and read are plain reads. `notes_delete` moves a note to the trash (the owner
// restores it from there); there is no delete for good.

/** Who an edit shows as in an open page. */
export const ASSISTANT_AUTHOR: NotesAuthor = {
	name: "Assistant",
	color: "#0ea5e9",
};

/** The most text one call writes, and the most `notes_read` returns. */
const MAX_WRITE_CHARS = 50_000;
const MAX_READ_CHARS = 30_000;
const MAX_LISTED = 40;

const Tags = z.array(z.string().max(64)).max(20);

/** The Notes service the app was started with (`deps.notes`), or undefined (feature off, or not wired). */
function serviceOf(deps: Record<string, unknown>): NotesService | undefined {
	const value = deps.notes;
	return isRecord(value) && "store" in value && "events" in value
		? (value as unknown as NotesService)
		: undefined;
}

const describe = (node: NoteNode, paths: Map<string, string>): string => {
	const tags = node.tags.length > 0 ? ` [${node.tags.join(", ")}]` : "";
	const path = paths.get(node.id);
	return `${node.id} ${node.kind} "${node.title}"${tags}${path ? ` in ${path}` : ""}`;
};

/** "Work / Plans" for every node: the titles of the folders above it. */
function pathsOf(tree: readonly NoteNode[]): Map<string, string> {
	const byId = new Map(tree.map((node) => [node.id, node]));
	const paths = new Map<string, string>();
	for (const node of tree) {
		const names: string[] = [];
		let parent = node.parentId === null ? undefined : byId.get(node.parentId);
		for (let depth = 0; parent && depth < 32; depth += 1) {
			names.unshift(parent.title);
			parent = parent.parentId === null ? undefined : byId.get(parent.parentId);
		}
		if (names.length > 0) paths.set(node.id, names.join(" / "));
	}
	return paths;
}

const listing = (nodes: NoteNode[], tree: NoteNode[]): string => {
	if (nodes.length === 0) return "Nothing found.";
	const paths = pathsOf(tree);
	const shown = nodes.slice(0, MAX_LISTED);
	const more =
		nodes.length > shown.length
			? `\n(${nodes.length - shown.length} more; narrow the search)`
			: "";
	return shown.map((node) => describe(node, paths)).join("\n") + more;
};

/** A node that exists and is not in the trash (the tool never works on trashed notes). */
async function liveNode(ctx: ToolCtx, id: string): Promise<NoteNode> {
	const tree = await asOwner(ctx, () => ctx.caller.notes.tree());
	const node = tree.find((n) => n.id === id);
	if (!node || node.trashedAt !== null)
		throw new ToolFailure("There is no such note.");
	// A note below a trashed folder counts as trashed.
	let parent =
		node.parentId === null
			? undefined
			: tree.find((n) => n.id === node.parentId);
	for (let depth = 0; parent && depth < 32; depth += 1) {
		if (parent.trashedAt !== null)
			throw new ToolFailure("There is no such note.");
		const above = parent.parentId;
		parent = above === null ? undefined : tree.find((n) => n.id === above);
	}
	return node;
}

export const notesTools: ToolModule = (registry, deps) => {
	registry.registerTool({
		name: "notes_search",
		shows: "find",
		description:
			"Search the owner's notes by words in the title, tags or text (all words must match), or list the notes with one tag. Returns id, kind, title, tags and folder path of each hit.",
		risk: "read",
		input: z.object({
			query: z
				.string()
				.max(200)
				.describe("Words to search for; may be empty when a tag is given."),
			tag: z.string().max(64).optional().describe("Only notes with this tag."),
		}),
		async execute(input, ctx): Promise<ToolResult> {
			const hits = await asOwner(ctx, () =>
				ctx.caller.notes.search({
					query: input.query,
					...(input.tag === undefined ? {} : { tag: input.tag }),
				}),
			);
			const tree =
				hits.length > 0
					? await asOwner(ctx, () => ctx.caller.notes.tree())
					: [];
			return { text: listing(hits, tree) };
		},
	});

	registry.registerTool({
		name: "notes_read",
		shows: "read",
		description:
			"Read a note. A page returns its title, tags and text (headings, lists and quotes as Markdown; long pages are cut). A folder returns what it holds. Without an id it lists the top level.",
		risk: "read",
		input: z.object({ id: NoteId.optional() }),
		async execute(input, ctx): Promise<ToolResult> {
			const tree = await asOwner(ctx, () => ctx.caller.notes.tree());
			const live = tree.filter((node) => node.trashedAt === null);
			if (input.id === undefined)
				return {
					text: listing(
						live.filter((node) => node.parentId === null),
						tree,
					),
				};
			const node = await liveNode(ctx, input.id);
			if (node.kind === "folder")
				return {
					text: `Folder "${node.title}":\n${listing(
						live.filter((n) => n.parentId === node.id),
						tree,
					)}`,
				};
			const service = serviceOf(deps);
			if (!service) throw new ToolFailure("Notes is not available.");
			checkpoint(ctx);
			const slate = await createNoteContentSource(service.store).slateJson(
				node.id,
			);
			const { text, cut } = textOfSlate(slate ?? [], MAX_READ_CHARS);
			const tags =
				node.tags.length > 0 ? `Tags: ${node.tags.join(", ")}\n` : "";
			const body = text === "" ? "(empty)" : text;
			return {
				text: `Page ${node.id} "${node.title}"\n${tags}\n${body}${cut ? "\n\n(the page is longer; the rest is not shown)" : ""}`,
			};
		},
	});

	registry.registerTool({
		name: "notes_create",
		shows: "change",
		// The text goes into the page through the live editor, not through a router: judged here.
		policy: { app: "notes", kind: "change" },
		description:
			"Create a page (or a folder) in the owner's notes, optionally with text and tags. Text is plain text with a little Markdown: # headings, - bullets, 1. numbers, - [ ] tasks, > quotes. Put it in a folder with parentId.",
		risk: "safe",
		input: z.object({
			title: z.string().max(200),
			text: z.string().max(MAX_WRITE_CHARS).optional(),
			parentId: NoteId.optional().describe(
				"A folder id; omitted: the top level.",
			),
			kind: z.enum(["page", "folder"]).optional(),
			tags: Tags.optional(),
		}),
		async execute(input, ctx): Promise<ToolResult> {
			const title = NoteTitle.safeParse(input.title);
			if (!title.success)
				throw new ToolFailure(
					title.error.issues[0]?.message ?? "That title is not valid.",
				);
			const kind = input.kind ?? "page";
			if (kind === "folder" && input.text !== undefined)
				throw new ToolFailure("A folder has no text.");
			const created = await asOwner(ctx, () =>
				ctx.caller.notes.create({
					parentId: input.parentId ?? null,
					kind,
					title: title.data,
				}),
			);
			try {
				if (input.tags && input.tags.length > 0)
					await asOwner(ctx, () =>
						ctx.caller.notes.setTags({
							id: created.id,
							tags: input.tags ?? [],
						}),
					);
				if (input.text !== undefined && input.text.trim() !== "")
					await writeText(ctx, deps, created.id, input.text, "append");
			} catch (error) {
				if (error instanceof ToolFailure)
					throw new ToolFailure(
						`The ${kind} ${created.id} was created, but ${lower(error.message)}`,
					);
				throw error;
			}
			const written = kind === "page" ? await pageText(deps, created.id) : "";
			return {
				text: `Created ${kind} ${created.id} "${created.title}".`,
				...(written && {
					facts: {
						change: { path: created.title, before: "", after: written },
					},
				}),
			};
		},
	});

	registry.registerTool({
		name: "notes_edit",
		shows: "change",
		policy: { app: "notes", kind: "change" },
		description:
			"Change a page: its title, its tags, or its text. text with mode append (the default) adds to the end; mode replace swaps the whole text (pictures and files in the page are lost). The owner sees the change in an open editor at once. Read the page first.",
		risk: "safe",
		input: z.object({
			id: NoteId,
			title: z.string().max(200).optional(),
			tags: Tags.optional().describe("Replaces the page's tags."),
			text: z.string().max(MAX_WRITE_CHARS).optional(),
			mode: z.enum(["append", "replace"]).optional(),
		}),
		async execute(input, ctx): Promise<ToolResult> {
			if (
				input.title === undefined &&
				input.tags === undefined &&
				input.text === undefined
			)
				throw new ToolFailure("Say what to change: title, tags or text.");
			if (input.mode !== undefined && input.text === undefined)
				throw new ToolFailure("mode needs text.");
			const title =
				input.title === undefined
					? undefined
					: NoteTitle.safeParse(input.title);
			if (title && !title.success)
				throw new ToolFailure(
					title.error.issues[0]?.message ?? "That title is not valid.",
				);
			const node = await liveNode(ctx, input.id);
			if (node.kind !== "page" && input.text !== undefined)
				throw new ToolFailure("A folder has no text.");
			const done: string[] = [];
			if (title?.success && title.data !== node.title) {
				await asOwner(ctx, () =>
					ctx.caller.notes.rename({ id: node.id, title: title.data }),
				);
				done.push("title");
			}
			if (input.tags !== undefined) {
				await asOwner(ctx, () =>
					ctx.caller.notes.setTags({ id: node.id, tags: input.tags ?? [] }),
				);
				done.push("tags");
			}
			let change: { path: string; before: string; after: string } | undefined;
			if (input.text !== undefined) {
				const before = await pageText(deps, node.id);
				await writeText(ctx, deps, node.id, input.text, input.mode ?? "append");
				const after = await pageText(deps, node.id);
				if (before !== undefined && after !== undefined)
					change = { path: node.title, before, after };
				done.push(
					input.mode === "replace" ? "text (replaced)" : "text (added)",
				);
			}
			return {
				text:
					done.length > 0
						? `Changed ${done.join(", ")} of "${node.title}" (${node.id}).`
						: `Nothing to change in "${node.title}" (${node.id}).`,
				...(change && { facts: { change } }),
			};
		},
	});

	registry.registerTool({
		name: "notes_delete",
		shows: "pairs",
		description:
			"Move a note (and everything inside a folder) to the trash. The owner can restore it from the trash; this does not delete for good.",
		risk: "always",
		input: z.object({ id: NoteId }),
		async execute(input, ctx): Promise<ToolResult> {
			const node = await liveNode(ctx, input.id);
			await asOwner(ctx, () => ctx.caller.notes.trash({ id: node.id }));
			return {
				text: `Moved ${node.kind} "${node.title}" (${node.id}) to the trash.`,
			};
		},
	});
};

/** A page's text as `notes_read` words it, all of it, for the view of a change; undefined where it cannot be read. */
async function pageText(
	deps: Record<string, unknown>,
	id: string,
): Promise<string | undefined> {
	const service = serviceOf(deps);
	if (!service) return undefined;
	try {
		const slate = await createNoteContentSource(service.store).slateJson(id);
		return textOfSlate(slate ?? [], Number.POSITIVE_INFINITY).text;
	} catch {
		return undefined;
	}
}

const lower = (message: string): string =>
	message.length > 0
		? (message[0]?.toLowerCase() ?? "") + message.slice(1)
		: message;

/** Writes text into a page through the live-edit layer (append or replace). */
async function writeText(
	ctx: ToolCtx,
	deps: Record<string, unknown>,
	id: string,
	text: string,
	mode: "append" | "replace",
): Promise<void> {
	const live = serviceOf(deps)?.live;
	if (!live) throw new ToolFailure("Editing text is not available.");
	const blocks = slateBlocksOf(text);
	if (blocks.length === 0 && mode === "append") return;
	// The live editor is no call of the router, so what the router would refuse is asked first.
	await asOwner(ctx, () => ctx.caller.notes.writable({ id }));
	await asOwner(ctx, () =>
		live.edit(id, ASSISTANT_AUTHOR, (content) => {
			// Each block becomes an embedded XmlText, the shape the editor's binding (slate-yjs) reads and writes.
			const insert = slateNodesToInsertDelta(blocks as never);
			const length = content.length;
			content.applyDelta([
				...(length === 0
					? []
					: mode === "replace"
						? [{ delete: length }]
						: [{ retain: length }]),
				...insert,
			]);
		}),
	);
}
