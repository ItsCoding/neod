/**
 * True when the page came over plain HTTP from a host other than this machine, so the session and the panel traffic
 * can be read on the network. Loopback is exempt. `location.hostname` keeps the brackets of an IPv6 literal.
 */
export function isUnencryptedRemote(
	at: Pick<Location, "protocol" | "hostname"> = location,
): boolean {
	const loopback =
		at.hostname === "localhost" ||
		/^127\./.test(at.hostname) ||
		at.hostname === "[::1]" ||
		at.hostname === "::1";
	return at.protocol === "http:" && !loopback;
}

/**
 * What to tell the owner while the page reconnects: after "Close the plain HTTP address" neo exits and starts again on
 * 127.0.0.1, so the HTTPS page is away for a few seconds and comes back by itself. Nothing for a plain-HTTP page.
 */
export function reconnectHint(
	at: Pick<Location, "protocol"> = location,
): string | null {
	return at.protocol === "https:"
		? "If you just closed the plain address, neod restarts on its HTTPS address; this page reconnects by itself."
		: null;
}
