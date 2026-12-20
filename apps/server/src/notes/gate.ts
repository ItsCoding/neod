import type { FastifyRequest } from "fastify";
import type { FilesGateDeps, Gate } from "../files/gate.js";

// The gate of the notes' plain HTTP routes. The rules of the file browser's gate (`files/gate.ts`) with three
// differences: ordinary note edits do not need a recent password login (spec, tRPC section); a read judges the
// browser's own `Sec-Fetch-Site` first, because an <img> request from our own page carries no Origin and may carry no
// Referer; and the transport rule of the terminal (HTTPS, Tailscale or local only) is NOT applied. Notes are not a shell,
// and the tRPC calls and the sync socket of the same app do not apply it either, so an image must not be refused on a
// connection where the text of the same page syncs. The session cookie travels over the same transport as before.
// Refuses on any doubt.

function refererOrigin(referer: string | string[] | undefined): string | null {
	if (typeof referer !== "string") return null;
	try {
		return new URL(referer).origin;
	} catch {
		return null;
	}
}

export function notesGate(
	deps: FilesGateDeps,
	request: FastifyRequest,
	options: { mutating: boolean },
): Gate {
	const raw = request.raw;
	const peer = deps.peerAddress?.(raw) ?? raw.socket.remoteAddress;
	const ip = deps.policy.clientIp(request, peer);
	const cookie = request.headers.cookie;
	const session = cookie
		? deps.auth.validate(cookie, deps.networkOf(raw))
		: null;
	if (!session || !deps.auth.isActive(session.id)) {
		return { ok: false, status: 401, error: "Sign in first" };
	}
	const origins = deps.policy.allowedOrigins();
	const origin = request.headers.origin;
	const site = request.headers["sec-fetch-site"];
	if (site === "cross-site" || site === "same-site") {
		return { ok: false, status: 403, error: "Forbidden" };
	}
	if (
		origin !== undefined &&
		!(typeof origin === "string" && origins.includes(origin))
	) {
		return { ok: false, status: 403, error: "Forbidden" };
	}
	if (options.mutating) {
		const token = request.headers["x-neo-csrf"];
		if (
			!deps.csrf.valid(
				session.id,
				typeof token === "string" ? token : undefined,
			)
		) {
			return { ok: false, status: 403, error: "CSRF token missing or wrong" };
		}
	} else if (
		origin === undefined &&
		site !== "same-origin" &&
		site !== "none"
	) {
		// no Origin and no (usable) Sec-Fetch-Site: an older client; the Referer must be our own page
		const ref = refererOrigin(request.headers.referer);
		if (ref === null || !origins.includes(ref)) {
			return { ok: false, status: 403, error: "Forbidden" };
		}
	}
	return { ok: true, session, ip };
}
