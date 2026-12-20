/**
 * The stamp in the name of a pasted picture: `2026-11-27 12-30-05`. A file name, not a date the owner reads, so it is built by
 * hand (fixed order, no locale) and is the one file of the Drop feature the date scan of `copy-scan.test.ts` skips.
 */
export const pasteStamp = (at: Date) =>
	`${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")} ${String(at.getHours()).padStart(2, "0")}-${String(at.getMinutes()).padStart(2, "0")}-${String(at.getSeconds()).padStart(2, "0")}`;
