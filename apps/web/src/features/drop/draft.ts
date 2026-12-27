import type { DropItemView } from "@neo/shared";
import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { ConfirmCancelledError } from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { refreshHistory, refreshLinks } from "./queries";
import {
	letGo,
	showInList,
	subscribeTransfers,
	type Transfer,
	transfersNow,
} from "./transfers";

// What has just been put in on Drop's page and the question about it: who is it for. It is kept outside the components,
// like the uploads, so that leaving the page does not forget what was chosen: the choice is carried out when the uploads
// are done, wherever the owner is then. An address made here is held only here, never in a query cache.

export type Who = "device" | "link" | "room";
export type Choice =
	| { who: "all" }
	| { who: "device"; id: string; name: string }
	| { who: "link" }
	| { who: "room" };

export type Result =
	| { type: "all" }
	| { type: "device"; id: string; name: string }
	| { type: "link" | "receive"; linkId: string; url: string }
	| { type: "room"; roomId: string; url: string };

export interface Draft {
	/** Which draft this is: what was started for another one is not put on this one. */
	serial: number;
	/** The card's own uploads (ids of `useTransfers`). */
	uploads: number[];
	/** Texts that were added, and the item "Share" was asked for. */
	items: DropItemView[];
	/** Asked for with "Share": the item was there before, and stays whatever happens. */
	shared: boolean;
	/** The choice that is pressed (for a device: its list is shown). */
	picked?: Who;
	/** What was chosen, carried out when everything is uploaded. */
	choice?: Choice;
	busy: boolean;
	/** How far the copy for one link of several files is. */
	copied?: { done: number; total: number };
	result?: Result;
	error?: string;
}

/** What carrying out a choice needs of the page. */
export interface DraftContext {
	queryClient: QueryClient;
	/** Runs a call that may ask to sign in again. */
	confirmed: <T>(run: () => Promise<T>) => Promise<T>;
	/** Says that a choice could not be carried out whose card is gone. */
	failed: (message: string) => void;
}

/** How often a copy that goes on in the background is asked about. */
const COPY_ASK_MS = 1000;

let draft: Draft | undefined;
/** Drafts that gave way to a newer one before their choice could be carried out. */
let waiting: Draft[] = [];
let context: DraftContext | undefined;
let serial = 0;
const listeners = new Set<() => void>();
let watching: (() => void) | undefined;

function tell(): void {
	const needed = draft !== undefined || waiting.length > 0;
	if (needed && !watching) {
		watching = subscribeTransfers(() => void advance());
	}
	if (!needed) {
		watching?.();
		watching = undefined;
	}
	for (const listener of listeners) listener();
}

/** Puts `next` on the page. What it replaces is let go, or waits on if it still has something to do. */
function set(next: Draft | undefined): void {
	const old = draft;
	draft = next;
	if (old && old.serial !== next?.serial) {
		if (old.choice && !old.result) {
			waiting = [...waiting, old];
			for (const id of old.uploads) showInList(id);
		} else for (const id of old.uploads) letGo(id);
	}
	tell();
}

const byNumber = (of: number): Draft | undefined =>
	draft?.serial === of ? draft : waiting.find((d) => d.serial === of);

/** Forgets a draft that waited, with what is left of its uploads. */
function finished(d: Draft): void {
	waiting = waiting.filter((other) => other.serial !== d.serial);
	for (const id of d.uploads) letGo(id);
	tell();
}

/** Changes a draft, if there still is the one with this number. */
function patch(of: number, change: Partial<Draft>): void {
	if (draft?.serial === of) {
		set({ ...draft, ...change });
		return;
	}
	const behind = waiting.find((d) => d.serial === of);
	if (!behind) return;
	const next = { ...behind, ...change };
	waiting = waiting.map((d) => (d.serial === of ? next : d));
	if (next.result || !next.choice) finished(next);
}

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};
const snapshot = () => draft;

export function useDraft(): Draft | undefined {
	return useSyncExternalStore(subscribe, snapshot, snapshot);
}

const fresh = (shared: boolean): Draft => ({
	serial: ++serial,
	uploads: [],
	items: [],
	shared,
	busy: false,
});

/** The draft that more is added to: the open one, or a new one when there is none or something was chosen. */
const open = (): Draft =>
	draft && !draft.result && !draft.shared && !draft.choice
		? draft
		: fresh(false);

export function addUpload(id: number): void {
	const d = open();
	set({ ...d, uploads: [...d.uploads, id], error: undefined });
}

export function addItem(item: DropItemView): void {
	const d = open();
	set({ ...d, items: [...d.items, item], error: undefined });
}

/** "Share" on a row: the question about an item that is already there. */
export function share(item: DropItemView): void {
	set({ ...fresh(true), items: [item] });
}

/** A link to send files to the owner, just made: nothing was put in. */
export function received(linkId: string, url: string): void {
	set({ ...fresh(false), result: { type: "receive", linkId, url } });
}

/** An item was taken back or deleted: the card does not ask about it any more. */
export function forgetItem(itemId: string): void {
	if (!draft || draft.result) return;
	const gone = uploadsOf(draft, transfersNow()).filter(
		(t) => t.item?.id === itemId,
	);
	const uploads = draft.uploads.filter((id) => !gone.some((t) => t.id === id));
	const items = draft.items.filter((item) => item.id !== itemId);
	if (
		uploads.length === draft.uploads.length &&
		items.length === draft.items.length
	) {
		return;
	}
	for (const t of gone) letGo(t.id);
	if (uploads.length === 0 && items.length === 0) set(undefined);
	else set({ ...draft, uploads, items });
}

/**
 * The page is left. A question nobody answered is over when everything is there: it stays in the list, for the owner's own
 * devices.
 */
export function leave(): void {
	if (!draft || draft.choice || draft.result) return;
	if (uploadsOf(draft, transfersNow()).every((t) => t.state === "done")) {
		set(undefined);
	}
}

export function pick(who: Who | undefined): void {
	if (draft) set({ ...draft, picked: who, error: undefined });
}

export function choose(choice: Choice, ctx: DraftContext): void {
	if (!draft || draft.busy || draft.result) return;
	context = ctx;
	set({
		...draft,
		choice,
		picked: choice.who === "all" ? "device" : choice.who,
		error: undefined,
	});
	void advance();
}

/** The transfers of this draft. One that was taken away elsewhere is not there any more. */
export const uploadsOf = (d: Draft, all: readonly Transfer[]): Transfer[] =>
	all.filter((t) => d.uploads.includes(t.id));

async function advance(): Promise<void> {
	for (const d of [...waiting, ...(draft ? [draft] : [])]) {
		await advanceOne(d.serial);
	}
}

async function advanceOne(of: number): Promise<void> {
	const d = byNumber(of);
	const ctx = context;
	if (!d?.choice || d.busy || d.result || !ctx) return;
	const uploads = uploadsOf(d, transfersNow());
	// everything it held was taken away elsewhere
	if (uploads.length === 0 && d.items.length === 0) {
		if (draft?.serial === of) set(undefined);
		else finished(d);
		return;
	}
	const single = d.uploads.length + d.items.length === 1;
	const done = uploads.every((t) => t.state === "done");
	// A link for one file that is still uploading is made at once: it says so to whoever opens it.
	const ahead =
		d.choice.who === "link" && single && !done
			? uploads.find((t) => t.state === "uploading" && t.uploadId)
			: undefined;
	if (!done && !ahead) return;
	const { choice } = d;
	patch(of, { busy: true, error: undefined });
	try {
		const ids = [
			...uploads.flatMap((t) => (t.item ? [t.item.id] : [])),
			...d.items.map((item) => item.id),
		];
		const result = ahead?.uploadId
			? await linkAhead(ahead.uploadId, ctx)
			: await carryOut(choice, ids, nameOfDraft(d, uploads), of, ctx);
		patch(of, { busy: false, copied: undefined, result });
	} catch (error) {
		const message =
			error instanceof ConfirmCancelledError ? undefined : errorText(error);
		if (message && draft?.serial !== of) ctx.failed(message);
		patch(of, {
			busy: false,
			copied: undefined,
			choice: undefined,
			picked: undefined,
			error: message,
		});
	}
}

/** What a room made of these is called: the first one's name, and how many more there are. */
function nameOfDraft(d: Draft, uploads: Transfer[]): string {
	const names = [
		...uploads.map((t) => t.name),
		...d.items.map((item) => item.name),
	];
	const [first = "Files"] = names;
	const stem = names.length === 1 ? first.replace(/\.[^.]{1,8}$/, "") : first;
	const more = names.length > 1 ? ` and ${names.length - 1} more` : "";
	return `${Array.from(stem)
		.slice(0, 80 - more.length)
		.join("")
		.trim()}${more}`;
}

async function linkAhead(uploadId: string, ctx: DraftContext): Promise<Result> {
	const made = await ctx.confirmed(() =>
		trpcClient.drop.links.ahead.mutate({ uploadId }),
	);
	refreshLinks(ctx.queryClient);
	return { type: "link", linkId: made.link.id, url: made.url };
}

async function carryOut(
	choice: Choice,
	itemIds: string[],
	name: string,
	of: number,
	ctx: DraftContext,
): Promise<Result> {
	if (choice.who === "all") return { type: "all" };
	if (choice.who === "device") {
		for (const itemId of itemIds) {
			await ctx.confirmed(() =>
				trpcClient.drop.sendTo.mutate({ deviceId: choice.id, itemId }),
			);
		}
		refreshHistory(ctx.queryClient);
		return { type: "device", id: choice.id, name: choice.name };
	}
	if (choice.who === "room") {
		const made = await ctx.confirmed(() =>
			trpcClient.drop.rooms.create.mutate({
				title: name,
				directAllowed: false,
				itemIds,
			}),
		);
		refreshLinks(ctx.queryClient);
		refreshHistory(ctx.queryClient);
		return { type: "room", roomId: made.room.id, url: made.url };
	}
	const [only] = itemIds;
	if (itemIds.length === 1 && only) {
		const made = await ctx.confirmed(() =>
			trpcClient.drop.links.create.mutate({ kind: "download", itemId: only }),
		);
		refreshLinks(ctx.queryClient);
		return { type: "link", linkId: made.link.id, url: made.url };
	}
	let copy = await ctx.confirmed(() =>
		trpcClient.drop.links.bundle.mutate({ itemIds }),
	);
	while (copy.state === "running") {
		patch(of, { copied: { done: copy.copiedBytes, total: copy.totalBytes } });
		await new Promise((done) => setTimeout(done, COPY_ASK_MS));
		copy = await trpcClient.drop.links.freezeStatus.query({
			jobId: copy.jobId,
		});
	}
	if (copy.state === "failed") throw new Error(copy.error);
	refreshLinks(ctx.queryClient);
	return { type: "link", linkId: copy.created.link.id, url: copy.created.url };
}

/**
 * Closes the card. What is still uploading carries on. With `takeAway` what was put in is undone instead: uploads stop,
 * and what is there goes again (never an item "Share" was asked for).
 */
export function close(
	transfers: {
		cancel: (id: number) => void;
		dismiss: (id: number) => void;
	},
	takeAway?: (itemId: string) => void,
): void {
	const d = draft;
	if (!d) return;
	if (takeAway) {
		for (const t of uploadsOf(d, transfersNow())) {
			if (t.state === "uploading") transfers.cancel(t.id);
			else transfers.dismiss(t.id);
			if (t.item) takeAway(t.item.id);
		}
		if (!d.shared) for (const item of d.items) takeAway(item.id);
	}
	draft = undefined;
	if (!takeAway) for (const id of d.uploads) letGo(id);
	tell();
}

/** Forgets the draft and everything that waits (tests). */
export function resetDraft(): void {
	context = undefined;
	draft = undefined;
	waiting = [];
	tell();
}
