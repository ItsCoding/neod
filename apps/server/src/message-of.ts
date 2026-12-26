/** What went wrong, as text: the message of an error, else the value itself. */
export const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);
