import { z } from "zod";
import { DeviceInfo, SessionId } from "./terminal.js";

/**
 * Pasting files into a terminal session (docs/superpowers/specs/terminal-paste-files-as-built.md): the browser uploads a
 * file with `POST /api/terminal/<session>/paste` and types the path the server answers with into the session.
 */
export const PASTE = {
	/** Largest file, checked against the declared size and again while the body streams. */
	MAX_FILE_BYTES: 25 * 1024 * 1024,
	/** Files per paste of files (the browser sends one request per file). */
	MAX_FILES: 8,
	/** Uploads one session takes within `WINDOW_MS`: more than one paste of files, and a note's 10 pictures fit. */
	MAX_PER_WINDOW: 20,
	WINDOW_MS: 60_000,
	/** Uploads of one session at the same time. */
	MAX_CONCURRENT: 3,
	/** An upload that sends nothing for this long is dropped. */
	IDLE_MS: 30_000,
	/** Once the whole body is sent, the machine has this long to finish storing it. */
	FINISH_MS: 60_000,
	/** The path of the upload route for a session. */
	path: (sessionId: string): string => `/api/terminal/${sessionId}/paste`,
} as const;

/** The query of the upload route. The destination is never part of it: the server derives it from the session. */
export const PasteQuery = z.object({
	/** The browser's device id: only the session's controller may upload. */
	device: DeviceInfo.shape.id,
	/** The file's name as the browser knows it. Only its extension (whitelisted) and a short sanitised form are ever used. */
	name: z.string().max(1024).optional(),
});
export type PasteQuery = z.infer<typeof PasteQuery>;

export const PasteParams = z.object({ sessionId: SessionId });

/** The answer: where the file is now, on the machine the session runs on. */
export const PasteResult = z.object({
	ok: z.literal(true),
	/** Absolute path on the session's machine. */
	path: z.string().min(1),
	size: z.number().int().nonnegative(),
	/** The original name, sanitised and cut short: for the toast only. */
	name: z.string(),
});
export type PasteResult = z.infer<typeof PasteResult>;
