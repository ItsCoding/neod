import type { FullAnswer } from "@neo/server";
import type { ClaudeFullField } from "@neo/shared";
import { createContext, useContext, useMemo } from "react";
import { trpcClient } from "@/lib/trpc";

/** The pane and the Claude session whose transcript the thread shows; `src` of an item is an offset in that session's file. */
export interface FullTarget {
	terminalId: string;
	sessionId: string;
}

/**
 * Null where the items do not belong to the session's own transcript (an agent's lane, a thread of an earlier conversation, a
 * view without a session): there the cards offer no "Show all" and no image buttons.
 */
export const FullContext = createContext<FullTarget | null>(null);

/** The image types the server sends (the same list as the server's): anything else is never made into a blob. */
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

export interface FullApi {
	/** The whole field of the item whose transcript line starts at byte `src`. */
	load(
		src: number,
		itemId: string,
		field: ClaudeFullField,
	): Promise<FullAnswer>;
	/** The `index`-th image of the item as a `blob:` URL; the caller revokes it. */
	image(src: number, itemId: string, index: number): Promise<string>;
}

function bytesOf(base64: string): Uint8Array {
	const raw = atob(base64);
	const out = new Uint8Array(raw.length);
	for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
	return out;
}

/** Null when no session of this thread can be read from (see `FullContext`). */
export function useFull(): FullApi | null {
	const target = useContext(FullContext);
	const terminalId = target?.terminalId;
	const sessionId = target?.sessionId;
	return useMemo(() => {
		if (!terminalId || !sessionId) return null;
		return {
			load: async (src, itemId, field) =>
				(await trpcClient.terminal.claude.full.query({
					id: terminalId,
					sessionId,
					src,
					itemId,
					field,
				})) as FullAnswer,
			image: async (src, itemId, index) => {
				const chunks: Uint8Array[] = [];
				let type = "";
				let parts = 1;
				for (let part = 0; part < parts; part++) {
					const answer = await trpcClient.terminal.claude.image.query({
						id: terminalId,
						sessionId,
						src,
						itemId,
						index,
						part,
					});
					if (!IMAGE_TYPES.includes(answer.mediaType))
						throw new Error("This image type is not shown");
					if (part === 0) {
						type = answer.mediaType;
						parts = Math.min(Math.max(answer.parts, 1), 64);
					}
					chunks.push(bytesOf(answer.data));
				}
				return URL.createObjectURL(new Blob(chunks as BlobPart[], { type }));
			},
		};
	}, [terminalId, sessionId]);
}
