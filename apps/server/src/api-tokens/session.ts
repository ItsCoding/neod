import { NeoError } from "@neo/shared";
import type { RunOwner } from "../assistant/service.js";
import { OWNER_ID, SESSION_MS, type Session } from "../auth/sessions.js";
import type { Context } from "../context.js";

// The session of an API token call (spec 4.4). A token is not a browser: it has no cookie, so the call runs the routers in-process
// as the owner, in a session made up for the call. Everything a router guards still applies:
//  - the session is live while its token is (`sessionActive`), so a revoke ends the very next call;
//  - a call needs some live session of the owner on any network (`requireTokenSession`: a token never signs in itself);
//  - the transport rule is judged on the real connection of the `/mcp` request, which `base` still carries;
//  - CSRF is the HMAC of the session id like any session's, sent as the header the page would send.

/** The context a router is called with for one call of a token. Built fresh per call (and per attempt), so a sign-in between two calls counts. */
export function tokenContext(
	base: Context,
	token: { id: string; name: string },
): Context {
	const now = base.deps.clock();
	const row = base.services.apiTokens?.get(token.id);
	const session: Session = {
		id: `token:${token.id}`,
		tokenId: token.id,
		ownerId: OWNER_ID,
		createdAt: now,
		lastSeenAt: now,
		expiresAt: row?.expiresAt ?? now + SESSION_MS,
		// The call comes in on the network of the `/mcp` request; a token is no known device.
		network: base.network,
		deviceId: "",
	};
	const noHttp = () => {
		throw new NeoError("INVALID", "This call needs a plain HTTP request");
	};
	return {
		...base,
		session,
		csrfHeader: base.csrf.token(session.id),
		// A token call is no cookie session: nothing in it may look a cookie up again.
		cookie: undefined,
		apiToken: { id: token.id, name: token.name },
		// The call carries no marker of the Assistant; its rows say `token:<name>`.
		assistant: undefined,
		requireHttp: noHttp,
		setCookie: noHttp,
	};
}

/** The owner of a token call, as the Assistant's gates read it (`withExternalOwner`): the session is made again each time it is asked for. */
export function tokenOwner(
	base: Context,
	token: { id: string; name: string },
	shellAllowed = false,
): RunOwner {
	return {
		ownerId: OWNER_ID,
		ip: base.ip,
		shellAllowed,
		context: () => tokenContext(base, token),
	};
}
