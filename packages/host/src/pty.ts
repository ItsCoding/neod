import type { IPty } from "@lydell/node-pty";

/**
 * Writes raw bytes to a pty opened with `encoding: null`. The library's type says `string`, but the socket under it
 * takes a Buffer, and bytes that are not valid UTF-8 must reach the program unchanged.
 */
export function writePty(
	pty: Pick<IPty, "write">,
	data: Uint8Array | string,
): void {
	pty.write(
		typeof data === "string" ? data : (Buffer.from(data) as unknown as string),
	);
}

/** What `onData` delivers for a pty opened with `encoding: null` (typed as string). */
export function chunkOf(data: string | Uint8Array): Uint8Array {
	return typeof data === "string" ? Buffer.from(data) : data;
}
