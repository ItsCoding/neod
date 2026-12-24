import { isFilesBusy } from "@neo/shared";
import type { QueryClient } from "@tanstack/react-query";
import { neoCode } from "@/lib/errors";
import { UploadError } from "./upload";

/**
 * What was last heard of each saved server. Every call to a server that neod cannot reach, or that refused its key, is one
 * ssh sign-in, and a server with a ban for failed sign-ins locks neod out. So a refusal is noted here, whatever call met it
 * (also one the query cache forgets: an opened file, a change, an upload), and nothing more is asked on its own afterwards.
 */
export interface Heard {
	/** How often it has refused: work queued before the latest refusal is not tried. */
	refusals: number;
	/** What the latest refusal said. */
	message: string;
	/** The latest thing heard is a refusal: no query of it is asked again by itself. */
	down: boolean;
}

// one for each query client: a page has one
const all = new WeakMap<QueryClient, Map<string, Heard>>();

export function heardOf(client: QueryClient, serverId: string): Heard {
	let servers = all.get(client);
	if (!servers) {
		servers = new Map();
		all.set(client, servers);
	}
	let heard = servers.get(serverId);
	if (!heard) {
		heard = { refusals: 0, message: "", down: false };
		servers.set(serverId, heard);
	}
	return heard;
}

/** The server itself is not there for neod; neod being full for a moment is not that. */
export function isRefusal(error: unknown): error is Error {
	return (
		error instanceof Error &&
		(neoCode(error) === "UNAVAILABLE" ||
			(error instanceof UploadError && error.status === 503)) &&
		!isFilesBusy(error.message)
	);
}

export function noteRefusal(heard: Heard, error: unknown) {
	if (!isRefusal(error)) return;
	heard.refusals += 1;
	heard.message = error.message;
	heard.down = true;
}
