import { isFilesBusy } from "@neo/shared";
import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { isNeodOwn, neoCode } from "@/lib/errors";
import { UploadError } from "./upload";

/**
 * What was last heard of each saved server and each machine. Every call to one that neod cannot reach, or that refused its
 * key, is one ssh sign-in, and a computer with a ban for failed sign-ins locks neod out. So a refusal is noted here, whatever
 * call met it (also one the query cache forgets: an opened file, a change, an upload), and nothing more is asked on its own
 * afterwards. One is kept for each place, by its id (a server's) or its UUID (a machine's).
 */
export interface Heard {
	/** How often it has refused: work queued before the latest refusal is not tried. */
	refusals: number;
	/** What the latest refusal said. */
	message: string;
	/** The latest thing heard is a refusal: no query of it is asked again by itself. */
	down: boolean;
	/** What a machine was like when it did not answer: the mark in the sidebar holds only while it is still like that. */
	at?: string | undefined;
}

// one for each query client: a page has one
const all = new WeakMap<QueryClient, Map<string, Heard>>();

export function heardOf(client: QueryClient, placeId: string): Heard {
	let places = all.get(client);
	if (!places) {
		places = new Map();
		all.set(client, places);
	}
	let heard = places.get(placeId);
	if (!heard) {
		heard = { refusals: 0, message: "", down: false };
		places.set(placeId, heard);
	}
	return heard;
}

// the sidebar marks a machine that did not answer, so it has to hear of a change
let version = 0;
const listeners = new Set<() => void>();
const changed = () => {
	version += 1;
	for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};

/** Draws again whenever something new was heard of a place. */
export const useHeardChanges = () =>
	useSyncExternalStore(subscribe, () => version);

/** The place cannot be asked now, so what waits for it is not tried; neod being full for a moment is not that. */
export function isRefusal(error: unknown): error is Error {
	return (
		error instanceof Error &&
		(error instanceof UploadError
			? error.status === 503
			: neoCode(error) === "UNAVAILABLE") &&
		!isFilesBusy(error.message)
	);
}

/**
 * neod's own word (the place is stopped, its list of machines is not read yet, the ssh key vault is off, the key was
 * refused): not silence, so it marks nothing as "Not responding".
 */
const isOwn = (error: Error) =>
	error instanceof UploadError ? error.code === "NEOD" : isNeodOwn(error);

export function noteRefusal(heard: Heard, error: unknown, at?: string) {
	if (!isRefusal(error)) return;
	heard.refusals += 1;
	heard.message = error.message;
	if (!isOwn(error)) heard.at = at;
	// an earlier silence that was answered since is not brought back
	else if (!heard.down) heard.at = undefined;
	heard.down = true;
	changed();
}

/** It did not answer, said by no failed call: the look at a machine that found it silent. */
export function noteSilent(heard: Heard, at: string) {
	heard.down = true;
	heard.at = at;
	changed();
}

/** Something of it was answered again. */
export function noteAnswered(heard: Heard) {
	if (!heard.down) return;
	heard.down = false;
	changed();
}
