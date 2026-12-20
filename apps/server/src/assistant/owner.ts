import { NeoError } from "@neo/shared";
import type { Context } from "../context.js";
import type { RunOwner } from "./service.js";

/**
 * The owner of a run, from the context of the request that started it. A tool calls the routers in-process with this: the CSRF header
 * is the session's own token, as the page would send it, and everything else (the peer, the Origin, the transport, the network)
 * stays what it was when the run started, so the transport rule and the access policy judge the connection the owner came in on.
 *
 * The run goes on while its own session is live. When that session merely timed out (its idle limit, its maximum length, or its device
 * signed in again) the run falls back to the newest live session of the owner on any network (the owner may have signed in again on
 * their phone while the first tab went idle). When the owner ended the session on purpose (a logout, a revoked device, the sessions
 * turning 2FA on ends, sign-in switched off there, `neo reset-password`, `neo sessions revoke`) the run stops with it, whatever other
 * sessions are live: its context has no session. An end on purpose that comes after the time-out stops it too (`endedByTime`). So
 * does a run when no live session is left. The run's own calls are not activity: asking is `isActive`, which does not move a
 * session's idle clock, so a run alone never keeps a session open past its network's idle limit.
 */
export function ownerOfContext(base: Context): RunOwner {
	return {
		ownerId: base.session?.ownerId ?? "owner",
		ip: base.ip,
		context(): Context {
			const own =
				base.session && base.deps.auth.isActive(base.session.id)
					? base.session
					: null;
			// Only a session that timed out hands its run over; one the owner ended is the end of the run (`isActive` just judged it).
			// A token's stand-in session has no row of its own (it is never `own`), and keeps falling back to a live session.
			const endedOnPurpose =
				base.session !== null &&
				base.session !== undefined &&
				base.session.tokenId === undefined &&
				!base.deps.auth.endedByTime(base.session.id);
			const session =
				own ?? (endedOnPurpose ? null : base.deps.auth.newestLive());
			return {
				...base,
				session,
				csrfHeader: session ? base.csrf.token(session.id) : undefined,
				// A run has no response to set a cookie on.
				requireHttp: () => {
					throw new NeoError("INVALID", "This call needs a plain HTTP request");
				},
				setCookie: () => {
					throw new NeoError("INVALID", "This call needs a plain HTTP request");
				},
			};
		},
	};
}
