import type { AccessIdentity, JwtVerifier } from "../cloudflare/access-jwt.js";
import { extractAccessToken } from "../cloudflare/access-jwt.js";

// The gate in front of the published panel (3.12, spec 4.7): every request on the tunnel ingress listener except
// `/hooks/*` needs a valid Cloudflare Access JWT for the panel application's audience. TOTP and neo's own session come
// after it, never instead of it. The audience is the panel application's tag: a JWT for a stack's application (a different
// audience) is refused, and so is one for another team or an expired one.

export interface PanelGateState {
	/** The panel application's audience tag. */
	aud: string;
	verifier: JwtVerifier;
	/** The public hostname the panel is published at. */
	hostname: string;
}

export type GateResult =
	| { ok: true; identity: AccessIdentity }
	| { ok: false; status: 401 | 404; reason: string };

/** `/hooks/` only. The signature check of the hook itself is the defence there; nothing else bypasses the gate. */
export const isHooksPath = (url: string | undefined): boolean =>
	typeof url === "string" && url.startsWith("/hooks/");

const hostOf = (header: unknown): string =>
	typeof header === "string"
		? (header.trim().toLowerCase().split(":")[0] ?? "")
		: "";

export async function checkPanelGate(
	state: PanelGateState | null,
	headers: Record<string, string | string[] | undefined>,
): Promise<GateResult> {
	// Not published: the panel does not exist on this listener.
	if (!state) return { ok: false, status: 404, reason: "not published" };
	if (hostOf(headers.host) !== state.hostname.toLowerCase())
		return { ok: false, status: 404, reason: "wrong host" };
	const token = extractAccessToken(headers);
	if (!token) return { ok: false, status: 401, reason: "no Access token" };
	try {
		const identity = await state.verifier.verify(token, state.aud);
		// a service token's pass is valid, and the panel is for a person
		if (!identity.subject)
			return {
				ok: false,
				status: 401,
				reason: "Access token refused: no person",
			};
		return { ok: true, identity };
	} catch (error) {
		const code = (error as { code?: string }).code ?? "invalid";
		return { ok: false, status: 401, reason: `Access token refused: ${code}` };
	}
}

export const SIGN_IN_PAGE =
	'<!doctype html><meta charset="utf-8"><title>Sign in</title><p>Sign in through Cloudflare Access to reach neod.</p>';
