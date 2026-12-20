import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { useToast } from "@/components/ui/toast";
import { refreshHistory, useItemActions } from "./queries";
import {
	deleteShare,
	purgeOldShares,
	readShare,
	type SharedEntry,
} from "./share-store";
import { useTransfers } from "./transfers";
import type { UploadSource } from "./upload-client";

// The other half of the PWA share target (public/sw.js): the service worker keeps what the OS shared and sends the page to
// `/desktop?open=/drop&share=<key>`. The page takes the key at start (before the router rewrites the address), and once the shell
// is up and signed in, the intake shows what is waiting and asks. Only Keep uploads it, through the normal client.

const PENDING = "neo.drop.share";
const KEY_SHAPE = /^[0-9a-f]{32}$/;

/**
 * Reads `share=<key>` from the address the page was opened at and keeps it for the intake (in sessionStorage, so that a sign-in in
 * between does not lose it). Called once, before the first render.
 */
export function captureShareKey(
	search: string = window.location.search,
	storage: Pick<Storage, "setItem"> = sessionStorage,
): string | null {
	const key = new URLSearchParams(search).get("share");
	if (!key || !KEY_SHAPE.test(key)) return null;
	storage.setItem(PENDING, key);
	return key;
}

/** What a share becomes: one source per file, and one text for the title, text and link that came with it. */
export function planShare(entry: SharedEntry): {
	sources: UploadSource[];
	text: string | null;
} {
	const sources = entry.files.map<UploadSource>((file) => ({
		kind: file.type.startsWith("image/") ? "image" : "file",
		name: file.name || "Shared file",
		blob: file.blob,
	}));
	// Many apps put the link in `text`: do not keep the same link twice.
	const parts = [entry.title, entry.text, entry.url]
		.map((p) => p.trim())
		.filter((p, i, all) => p !== "" && all.indexOf(p) === i)
		.filter((p, _i, all) => !all.some((o) => o !== p && o.includes(p)));
	return { sources, text: parts.length > 0 ? parts.join("\n") : null };
}

export interface IntakeDeps {
	read: (key: string) => Promise<SharedEntry | undefined>;
	remove: (key: string) => Promise<void>;
	upload: (source: UploadSource) => Promise<unknown>;
	addText: (text: string) => Promise<unknown>;
}

/**
 * Takes one stored share. Returns how many things were kept (0 when the entry is gone). The entry is deleted only after every
 * part went up, so a failed share is still there to be tried again (the hook keeps its key for the next page load); the error is
 * thrown. What went up before the failure stays in Drop, so a second try may add it twice.
 */
export async function takeShare(
	key: string,
	deps: IntakeDeps,
): Promise<number> {
	const entry = await deps.read(key);
	if (!entry) return 0;
	const { sources, text } = planShare(entry);
	for (const source of sources) await deps.upload(source);
	if (text) await deps.addText(text);
	await deps.remove(key);
	return sources.length + (text ? 1 : 0);
}

/** What is waiting for the owner's answer. */
export interface PendingShare {
	key: string;
	entry: SharedEntry;
	plan: ReturnType<typeof planShare>;
	/** How many items Keep makes. */
	count: number;
}

/** The key waiting for an answer, without taking it: it stays until the owner has decided (a reload asks again). */
export function peekPendingShare(
	storage: Pick<Storage, "getItem"> = sessionStorage,
): string | null {
	return storage.getItem(PENDING);
}

export function clearPendingShare(
	storage: Pick<Storage, "removeItem"> = sessionStorage,
): void {
	storage.removeItem(PENDING);
}

/**
 * Mounted once in the shell (by the Drop listener). A share that was posted to /drop/share is NOT uploaded by itself: any web page
 * can post a form there, and the service worker would keep it. It is shown to the owner ("Keep 3 shared items in Drop?"), and only
 * Keep uploads it; Discard (or closing the card) deletes it. Entries older than a day are purged on every start.
 */
export function useShareIntake() {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { addText } = useItemActions();
	const { start } = useTransfers();
	const [pending, setPending] = useState<PendingShare>();
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		void purgeOldShares().catch(() => {});
		const key = peekPendingShare();
		if (!key) return;
		let alive = true;
		void readShare(key).then(
			(entry) => {
				if (!alive) return;
				if (!entry) {
					clearPendingShare();
					return;
				}
				const plan = planShare(entry);
				const count = plan.sources.length + (plan.text ? 1 : 0);
				if (count === 0) {
					void deleteShare(key).catch(() => {});
					clearPendingShare();
					return;
				}
				setPending({ key, entry, plan, count });
			},
			() => {},
		);
		return () => {
			alive = false;
		};
	}, []);

	const keep = useCallback(async () => {
		if (!pending || busy) return;
		setBusy(true);
		try {
			const count = await takeShare(pending.key, {
				read: async () => pending.entry,
				remove: deleteShare,
				upload: async (source) => {
					if (!(await start(source))) throw new Error("An upload failed");
				},
				addText: (text) => addText.mutateAsync(text),
			});
			clearPendingShare();
			setPending(undefined);
			toast(`Shared ${count} ${count === 1 ? "item" : "items"}`, {
				kind: "success",
			});
			refreshHistory(queryClient);
		} catch (error) {
			// The entry and the key stay: the card is still there to try again.
			toast("Could not take the shared items", {
				kind: "error",
				sub: error instanceof Error ? error.message : undefined,
			});
		} finally {
			setBusy(false);
		}
	}, [pending, busy, start, addText, toast, queryClient]);

	const discard = useCallback(async () => {
		if (!pending || busy) return;
		await deleteShare(pending.key).catch(() => {});
		clearPendingShare();
		setPending(undefined);
	}, [pending, busy]);

	return { pending, busy, keep, discard };
}
