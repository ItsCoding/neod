// Reading stored JSON. The error of `JSON.parse` quotes the text, which is the owner's, and errors are logged: a damaged
// row says only what it is and which one.

/** `read` parses something stored (itself, or through drizzle's JSON columns). */
export function undamaged<T>(what: string, id: string, read: () => T): T {
	try {
		return read();
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		// No `cause`: it would be logged with the rest.
		throw new Error(`The stored ${what} of ${id} is damaged`);
	}
}

export const storedJson = <T>(text: string, what: string, id: string): T =>
	undamaged(what, id, () => JSON.parse(text) as T);
