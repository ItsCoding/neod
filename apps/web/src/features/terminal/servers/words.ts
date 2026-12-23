/** Sentences and small helpers that more than one server screen uses. */

/** The command of design section 4 that adds neod's line on the server. The line holds no quote: neod writes it. */
export const authorizeCommand = (line: string): string =>
	`mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '${line}' >> ~/.ssh/authorized_keys`;

/** `user@address:port`, IPv6 in brackets. */
export const addressOf = (server: {
	user: string;
	address: string;
	port: number;
}): string =>
	`${server.user}@${server.address.includes(":") ? `[${server.address}]` : server.address}:${server.port}`;

export const sessionsText = (count: number): string =>
	count === 1 ? "1 session" : `${count} sessions`;

/** "web-02 and db-01", "web-02, db-01 and nas-01". */
export const namesList = (names: readonly string[]): string =>
	names.length < 2
		? (names[0] ?? "")
		: `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
