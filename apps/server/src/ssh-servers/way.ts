import type { SshServerRow } from "./store.js";

/**
 * What a saved server is reached by, itself and its jump host: where, as whom, which host key and which sign-in. Another
 * one may be another computer, so what neod holds open or was allowed for the old one ends. The names, what was last seen
 * there and the marks of a refused sign-in are no part of it: a server that slept or was blocked for a while is reached the
 * same way again.
 */
export function wayOf(
	row: SshServerRow,
	get: (id: string) => SshServerRow | undefined,
): string {
	const jump = row.jumpId ? get(row.jumpId) : undefined;
	return JSON.stringify(
		(jump ? [jump, row] : [row]).map((hop) => [
			hop.id,
			hop.address,
			hop.port,
			hop.user,
			hop.hostKey,
			// a saved password is another one once it is saved anew; "Try again" tries the same
			...(hop.signIn === "key"
				? ["key", hop.keySource, hop.vaultKeyId]
				: ["password", hop.passwordSavedAt]),
		]),
	);
}
