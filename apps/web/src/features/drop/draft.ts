import type { DropItemView } from "@neo/shared";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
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
	/** The "Share" dialog is open on it: it says itself what did not work. */
	asking?: boolean;
	/** The card before this one had already been answered when something new was put in. */
	after?: boolean;
	/** Some of it was taken back while its copy was made: the link for the rest is offered. */
	rest?: boolean;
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
	/** Says how a choice ended whose card is gone. */
	done: (message: string) => void;
	/** Says that a choice could not be carried out whose card is gone. */
	failed: (message: string) => void;
}

/** How often a copy that goes on in the background is asked about; a question that does not arrive is asked more slowly. */
const COPY_ASK_MS = 1000;
const COPY_ASK_SLOWEST_MS = 5000;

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

/** How a choice ended, for a card that is not on the page any more. */
function endOf(result: Result): string {
	if (result.type === "all") return "It is on all your devices.";
	if (result.type === "device") return `Sent to ${result.name}.`;
	if (result.type === "room") return "The room is made. It is in your list.";
	if (result.type === "receive") {
		return "The link to receive files is made. It is in your list.";
	}
	return "The link is made. It is in your list.";
}

/** What did not happen because an upload stopped. */
function missed(choice: Choice): string {
	if (choice.who === "device") return `it was not sent to ${choice.name}`;
	if (choice.who === "room") return "no room was made";
	if (choice.who === "link") return "no link was made";
	return "it is not on your devices";
}

/** Puts `next` on the page. What it replaces is let go, or waits on if it still has something to do. */
function set(next: Draft | undefined): void {
	const old = draft;
	draft = next;
	if (old && old.serial !== next?.serial) {
		if (old.choice && !old.result) {
			waiting = [...waiting, old];
			for (const id of old.uploads) showInList(id);
		} else {
			// its card goes with it: what it showed is said once more
			if (old.result && next) context?.done(endOf(old.result));
			for (const id of old.uploads) letGo(id);
		}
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
const behind = () => waiting;

export function useDraft(): Draft | undefined {
	return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** The choices that are still to be carried out, of cards that gave way to a newer one. */
export function useWaiting(): readonly Draft[] {
	return useSyncExternalStore(subscribe, behind, behind);
}

/** What carrying out a choice needs of the page that shows this. */
export function useDraftContext(): DraftContext {
	const queryClient = useQueryClient();
	const confirmed = useRetryAfterConfirm();
	const toast = useToast();
	const ctx = useMemo(
		(): DraftContext => ({
			queryClient,
			confirmed,
			done: (message) => toast(message, { kind: "success" }),
			failed: (message) => toast(message, { kind: "error", duration: 10_000 }),
		}),
		[queryClient, confirmed, toast],
	);
	useEffect(() => {
		context = ctx;
	}, [ctx]);
	return ctx;
}

const fresh = (shared: boolean): Draft => ({
	serial: ++serial,
	uploads: [],
	items: [],
	shared,
	busy: false,
});

/**
 * The draft that more is added to: the card on the page while its choice has not run, so that the choice covers what is added
 * too. Once it runs or has run, a new card is started.
 */
function open(): Draft {
	if (draft && joins()) return draft;
	return { ...fresh(false), after: Boolean(draft?.busy || draft?.result) };
}

/**
 * The card something is added to. A waiting link or room is for other people: once it would cover more than it did, it is
 * asked for again, with the number.
 */
function added(d: Draft): Draft {
	const others = d.choice?.who === "link" || d.choice?.who === "room";
	return {
		...d,
		...(others ? { choice: undefined } : {}),
		rest: undefined,
		error: undefined,
	};
}

export function addUpload(id: number): void {
	const d = open();
	set({ ...added(d), uploads: [...d.uploads, id] });
}

export function addItem(item: DropItemView): void {
	const d = open();
	set({ ...added(d), items: [...d.items, item] });
}

/** "Share" on a row: the question about an item that is already there. Returns the draft's number. */
export function share(item: DropItemView): number {
	const next = { ...fresh(true), items: [item], asking: true };
	set(next);
	return next.serial;
}

/** The "Share" dialog was closed. A choice that is under way shows on the page from now on. */
export function closedShare(of: number): void {
	if (draft?.serial !== of) return;
	if (!draft.choice && !draft.result) set(undefined);
	else set({ ...draft, asking: false });
}

/** A link to send files to the owner, just made: nothing was put in. */
export function received(linkId: string, url: string): void {
	set({ ...fresh(false), result: { type: "receive", linkId, url } });
}

/** An item was taken back or deleted: the card does not speak of it any more. */
export function forgetItem(itemId: string): void {
	if (!draft) return;
	// a link and a room say themselves what became of them
	const { result } = draft;
	if (result && result.type !== "all" && result.type !== "device") return;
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
 * The page is left. A question nobody answered is over: its files stay in the list, for the owner's own devices, and nothing
 * put in later is added to them unseen.
 */
export function leave(): void {
	if (!draft || draft.choice || draft.result) return;
	set(undefined);
}

/** Presses one of the choices that ask for more. What was chosen before is undone: one choice at a time. */
export function pick(who: Who | undefined): void {
	if (!draft) return;
	set({
		...draft,
		picked: who,
		choice: undefined,
		rest: undefined,
		error: undefined,
	});
}

/** Whether something put in now would go onto the card on the page. */
export const joins = (): boolean =>
	draft !== undefined && !draft.result && !draft.shared && !draft.busy;

/** Calls off a choice that waits behind the card: what it held stays in the list. */
export function callOff(of: number): void {
	const behind = waiting.find((d) => d.serial === of);
	if (behind) finished(behind);
}

export function choose(choice: Choice, ctx: DraftContext): void {
	if (!draft || draft.busy || draft.result) return;
	context = ctx;
	set({
		...draft,
		choice,
		picked: choice.who === "all" ? "device" : choice.who,
		rest: undefined,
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
	// no card shows this one: a choice that cannot be carried out any more is dropped, with a word
	const stopped =
		draft?.serial === of ? undefined : uploads.find((t) => t.state === "error");
	if (stopped) {
		ctx.failed(
			`The upload of ${stopped.name} stopped, so ${missed(d.choice)}.`,
		);
		finished(d);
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
		if (draft?.serial !== of) ctx.done(endOf(result));
		patch(of, { busy: false, copied: undefined, result });
	} catch (error) {
		const message =
			error instanceof ConfirmCancelledError ? undefined : errorText(error);
		// said by the card or the "Share" dialog; where neither shows it, by a toast
		const seen = draft?.serial === of && (!draft.shared || draft.asking);
		if (message && !seen) ctx.failed(message);
		if (error instanceof TakenBack && seen && draft) {
			offerRest(draft, error);
			return;
		}
		patch(of, {
			busy: false,
			copied: undefined,
			choice: undefined,
			picked: undefined,
			error: message,
		});
	}
}

/** The server made no link: some of it was taken back while the copy was made. */
class TakenBack extends Error {
	constructor(
		message: string,
		readonly gone: string[],
	) {
		super(message);
	}
}

/** Takes what is gone off the card and keeps "Someone else" pressed, so the link for the rest is one press away. */
function offerRest(d: Draft, taken: TakenBack): void {
	const lost = uploadsOf(d, transfersNow()).filter((t) =>
		taken.gone.includes(t.item?.id ?? ""),
	);
	const uploads = d.uploads.filter((id) => !lost.some((t) => t.id === id));
	const items = d.items.filter((item) => !taken.gone.includes(item.id));
	for (const t of lost) letGo(t.id);
	if (uploads.length === 0 && items.length === 0) {
		set(undefined);
		return;
	}
	set({
		...d,
		uploads,
		items,
		busy: false,
		copied: undefined,
		choice: undefined,
		picked: "link",
		rest: true,
		error: taken.message,
	});
}

/** What a room made of these is called: the first one's name, and how many more there are. */
function nameOfDraft(d: Draft, uploads: Transfer[]): string {
	const names = [
		...uploads.map((t) => t.name),
		...d.items.map((item) => item.name),
	];
	const [first = "Files"] = names;
	// a name that is nothing but its ending keeps it
	const stem =
		names.length === 1 ? first.replace(/\.[^.]{1,8}$/, "") || first : first;
	const more = names.length > 1 ? ` and ${names.length - 1} more` : "";
	return `${Array.from(stem)
		.slice(0, 80 - more.length)
		.join("")
		.trim()}${more}`;
}

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Whether the server answered at all: a request that did not arrive has no data of its own. */
const answered = (error: unknown): boolean =>
	Boolean((error as { data?: unknown } | null)?.data);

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
	let pause = COPY_ASK_MS;
	while (copy.state === "running") {
		patch(of, { copied: { done: copy.copiedBytes, total: copy.totalBytes } });
		await wait(pause);
		try {
			copy = await trpcClient.drop.links.freezeStatus.query({
				jobId: copy.jobId,
			});
			pause = COPY_ASK_MS;
		} catch (error) {
			// The copy goes on whether the question arrives or not: only an answer of the server ends the asking.
			if (!answered(error)) {
				pause = Math.min(pause * 2, COPY_ASK_SLOWEST_MS);
				continue;
			}
			throw new Error(
				`${errorText(error)}. Look in your list before you choose again.`,
			);
		}
	}
	if (copy.state === "failed") {
		if (copy.gone) throw new TakenBack(copy.error, copy.gone);
		throw new Error(copy.error);
	}
	refreshLinks(ctx.queryClient);
	return { type: "link", linkId: copy.created.link.id, url: copy.created.url };
}

/**
 * Closes the card. What is uploaded stays. With `stop`, uploads that are not finished are given up.
 */
export function close(
	transfers: {
		cancel: (id: number) => void;
		dismiss: (id: number) => void;
	},
	stop = false,
): void {
	const d = draft;
	if (!d) return;
	if (stop) {
		for (const t of uploadsOf(d, transfersNow())) {
			if (t.state === "uploading") transfers.cancel(t.id);
			else if (t.state === "error") transfers.dismiss(t.id);
		}
	}
	draft = undefined;
	for (const id of d.uploads) letGo(id);
	tell();
}

/** Forgets the draft and everything that waits (tests). */
export function resetDraft(): void {
	context = undefined;
	draft = undefined;
	waiting = [];
	tell();
}
