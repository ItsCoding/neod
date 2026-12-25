import type {
	NoteCreateInput,
	NoteMoveInput,
	NoteNode,
	NoteSearchInput,
	NoteSetTagsInput,
	NoteSetWidthInput,
	NotesDbCreateInput,
	NotesShares,
	NotesStatus,
} from "@neo/shared";
import {
	type QueryKey,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { createContext, useContext } from "react";
import { useOptimisticMutation } from "@/lib/mutations";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";
import { type NotesDbApi, trpcNotesDbApi } from "./db/api";
import { type NotesMentionsApi, trpcMentionsApi } from "./mentions/api";
import { type NotesThingsApi, trpcThingsApi } from "./things/api";
import { type NotesTerminalApi, trpcTerminalApi } from "./to-terminal/api";
import { type NoteVersionsApi, trpcVersionsApi } from "./versions/api";

/** What `notes.status` answers: where the files and the JSON backup go, how full that is, and how the copy is doing. */
export type StatusView = NotesStatus;

/** The `notes.*` procedures the app uses. The app talks to this, so tests can hand it a fake. */
export type NotesApi = {
	tree(): Promise<NoteNode[]>;
	create(input: NoteCreateInput): Promise<NoteNode>;
	rename(input: { id: string; title: string }): Promise<NoteNode>;
	move(input: NoteMoveInput): Promise<NoteNode>;
	trash(input: { id: string }): Promise<unknown>;
	restore(input: { id: string }): Promise<unknown>;
	deleteForever(input: { id: string }): Promise<unknown>;
	setTags(input: NoteSetTagsInput): Promise<NoteNode>;
	setWidth(input: NoteSetWidthInput): Promise<NoteNode>;
	search(input: NoteSearchInput): Promise<NoteNode[]>;
	status(): Promise<StatusView>;
	/** The NAS shares the notes may be kept on, and the one chosen now. */
	shares(): Promise<NotesShares>;
	/** Chooses the share (null: this machine's data directory). Needs a signed-in session. */
	chooseShare(input: { share: string | null }): Promise<StatusView>;
	/** The kept versions of pages. */
	versions: NoteVersionsApi;
	/** Databases. */
	db: NotesDbApi;
	/** neod's own things with their names and states. */
	things: NotesThingsApi;
	/** Which pages name a page or a thing. */
	mentions: NotesMentionsApi;
	/** "To terminal" on a code block. */
	terminal: NotesTerminalApi;
};

export const trpcNotesApi: NotesApi = {
	tree: () => trpcClient.notes.tree.query(),
	create: (input) => trpcClient.notes.create.mutate(input),
	rename: (input) => trpcClient.notes.rename.mutate(input),
	move: (input) => trpcClient.notes.move.mutate(input),
	trash: (input) => trpcClient.notes.trash.mutate(input),
	restore: (input) => trpcClient.notes.restore.mutate(input),
	deleteForever: (input) => trpcClient.notes.deleteForever.mutate(input),
	setTags: (input) => trpcClient.notes.setTags.mutate(input),
	setWidth: (input) => trpcClient.notes.setWidth.mutate(input),
	search: (input) => trpcClient.notes.search.query(input),
	status: () => trpcClient.notes.status.query(),
	shares: () => trpcClient.notes.shares.query(),
	chooseShare: (input) => trpcClient.notes.chooseShare.mutate(input),
	versions: trpcVersionsApi,
	db: trpcNotesDbApi,
	things: trpcThingsApi,
	mentions: trpcMentionsApi,
	terminal: trpcTerminalApi,
};

export const NotesApiContext = createContext<NotesApi>(trpcNotesApi);
export const useNotesApi = () => useContext(NotesApiContext);

export const treeKey = ["notes", "tree"] as const;
const searchKey = (query: string, tag: string | undefined) =>
	["notes", "search", query, tag ?? null] as const;
const statusKey = ["notes", "status"] as const;

/** How often the tree is read again while the app is open: edits on another device show up within this time. */
export const TREE_REFRESH_MS = 10_000;

/** Every note, trashed ones included, flat. Read again every few seconds and when the window gets focus. */
export function useNotesTree() {
	const api = useNotesApi();
	return useQuery({
		queryKey: treeKey,
		queryFn: () => api.tree(),
		refetchInterval: useInFrontInterval(TREE_REFRESH_MS, treeKey),
		refetchOnWindowFocus: true,
	});
}

export function useNotesSearch(query: string, tag: string | undefined) {
	const api = useNotesApi();
	const enabled = query.trim() !== "" || tag !== undefined;
	return useQuery({
		queryKey: searchKey(query.trim(), tag),
		queryFn: () => api.search({ query: query.trim(), tag }),
		enabled,
	});
}

export function useNotesStatus() {
	const api = useNotesApi();
	return useQuery({
		queryKey: statusKey,
		queryFn: () => api.status(),
		refetchInterval: useInFrontInterval(30_000, statusKey),
	});
}

/** The shares the notes may live on; read only while the settings are open. */
export function useNotesShares(enabled: boolean) {
	const api = useNotesApi();
	return useQuery({
		queryKey: ["notes", "shares"] as const,
		queryFn: () => api.shares(),
		enabled,
	});
}

/** The ids of a note and everything below it (live or trashed). */
const subtreeIds = (nodes: readonly NoteNode[], id: string): Set<string> => {
	const ids = new Set([id]);
	for (let grew = true; grew; ) {
		grew = false;
		for (const n of nodes) {
			if (n.parentId && ids.has(n.parentId) && !ids.has(n.id)) {
				ids.add(n.id);
				grew = true;
			}
		}
	}
	return ids;
};

/** The tree as it will be once `id` is in the trash: it and what lies below it, all stamped alike (like the server does). */
export function treeAfterTrash(
	nodes: readonly NoteNode[],
	id: string,
	at: number,
): NoteNode[] {
	const ids = subtreeIds(nodes, id);
	return nodes.map((n) =>
		ids.has(n.id) && n.trashedAt === null ? { ...n, trashedAt: at } : n,
	);
}

/** The tree as it will be once `id` is back: it and what was trashed with it. */
export function treeAfterRestore(
	nodes: readonly NoteNode[],
	id: string,
): NoteNode[] {
	const root = nodes.find((n) => n.id === id);
	if (!root || root.trashedAt === null) return [...nodes];
	const ids = subtreeIds(nodes, id);
	return nodes.map((n) =>
		ids.has(n.id) && n.trashedAt === root.trashedAt
			? { ...n, trashedAt: null }
			: n,
	);
}

/** The tree as it will be once `input.id` is under `input.parentId` at `input.index` (what `notes.move` does). */
export function treeAfterMove(
	nodes: readonly NoteNode[],
	input: NoteMoveInput,
): NoteNode[] {
	const others = nodes
		.filter(
			(n) =>
				n.trashedAt === null &&
				n.parentId === input.parentId &&
				n.id !== input.id,
		)
		.sort((a, b) => a.sort - b.sort || a.createdAt - b.createdAt);
	const at = Math.min(Math.max(0, input.index), others.length);
	const order = others.map((n) => n.id);
	order.splice(at, 0, input.id);
	return nodes.map((n) => {
		if (n.id === input.id) return { ...n, parentId: input.parentId, sort: at };
		const position = order.indexOf(n.id);
		return position >= 0 ? { ...n, sort: position } : n;
	});
}

/**
 * The tree mutations. Rename, move, trash and restore change the tree on screen at once and put it back, with a toast that says
 * why, when the server refuses (design rule 5); every one reads the notes again afterwards, also when it failed (the server's
 * state wins). Their failure is toasted here, so a caller that awaits one must not report the error again.
 */
export function useNotesMutations() {
	const api = useNotesApi();
	const queryClient = useQueryClient();
	const settle = () => {
		void queryClient.invalidateQueries({ queryKey: ["notes"] });
	};
	const options = { onSettled: settle };
	const everything = [["notes"] as QueryKey];
	const titleOf = (id: string): string =>
		queryClient.getQueryData<NoteNode[]>(treeKey)?.find((n) => n.id === id)
			?.title ?? "it";
	return {
		create: useMutation({
			mutationFn: (input: NoteCreateInput) => api.create(input),
			...options,
		}),
		createDatabase: useMutation({
			mutationFn: (input: NotesDbCreateInput) => api.db.create(input),
			// Waited for, so that the new database is in the tree when it is opened.
			onSettled: () => queryClient.invalidateQueries({ queryKey: ["notes"] }),
		}),
		rename: useOptimisticMutation<NoteNode, { id: string; title: string }>({
			mutationFn: (input) => api.rename(input),
			updates: [
				{
					queryKey: treeKey,
					updater: (nodes: NoteNode[], { id, title }) =>
						nodes.map((n) => (n.id === id ? { ...n, title } : n)),
				},
			],
			invalidate: everything,
			errorTitle: ({ id }) => `Could not rename "${titleOf(id)}"`,
		}),
		move: useOptimisticMutation<NoteNode, NoteMoveInput>({
			mutationFn: (input) => api.move(input),
			updates: [
				{
					queryKey: treeKey,
					updater: (nodes: NoteNode[], input) => treeAfterMove(nodes, input),
				},
			],
			invalidate: everything,
			errorTitle: ({ id }) => `Could not move "${titleOf(id)}"`,
		}),
		trash: useOptimisticMutation<unknown, string>({
			mutationFn: (id) => api.trash({ id }),
			updates: [
				{
					queryKey: treeKey,
					updater: (nodes: NoteNode[], id) =>
						treeAfterTrash(nodes, id, Date.now()),
				},
			],
			invalidate: everything,
			errorTitle: (id) => `Could not move "${titleOf(id)}" to the trash`,
		}),
		restore: useOptimisticMutation<unknown, string>({
			mutationFn: (id) => api.restore({ id }),
			updates: [
				{
					queryKey: treeKey,
					updater: (nodes: NoteNode[], id) => treeAfterRestore(nodes, id),
				},
			],
			invalidate: everything,
			errorTitle: (id) => `Could not restore "${titleOf(id)}"`,
		}),
		deleteForever: useMutation({
			mutationFn: (id: string) => api.deleteForever({ id }),
			...options,
		}),
		setWidth: useOptimisticMutation<NoteNode, NoteSetWidthInput>({
			mutationFn: (input) => api.setWidth(input),
			updates: [
				{
					queryKey: treeKey,
					updater: (nodes: NoteNode[], { id, fullWidth }) =>
						nodes.map((n) => (n.id === id ? { ...n, fullWidth } : n)),
				},
			],
			invalidate: everything,
			errorTitle: ({ id }) => `Could not change the width of "${titleOf(id)}"`,
		}),
		setTags: useMutation({
			mutationFn: (input: NoteSetTagsInput) => api.setTags(input),
			...options,
		}),
	};
}
