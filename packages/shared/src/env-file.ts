import { z } from "zod";

/** `neo.env` as Settings > Advanced shows it. A hidden or unreadable row carries no value at all. */
export const EnvFileView = z.strictObject({
	rows: z.array(
		z.strictObject({
			key: z.string(),
			/** As the file has it. */
			saved: z.string().nullable(),
			/** As the running server has it; null when it has none. */
			running: z.string().nullable(),
			/** Not on the list of harmless keys: no value leaves the server. */
			hidden: z.boolean(),
			/** The value in the file is not a plain one for its key, or its line cannot be followed: nothing of it leaves. */
			unreadable: z.boolean(),
			/** The running value is not a plain one for its key: it does not leave either. */
			runningUnreadable: z.boolean(),
			/** The server runs with something else than the file says: a restart would change it. */
			differs: z.boolean(),
		}),
	),
	/** The first line of the file that cannot be followed: no key after it is listed, and no value of the file is shown. */
	lostAt: z.number().int().positive().nullable(),
	/** Lines that are neither a comment nor an entry: counted, never shown. */
	others: z.number().int().nonnegative(),
});
export type EnvFileView = z.infer<typeof EnvFileView>;
