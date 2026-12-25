import {
	createRemoteJWKSet,
	errors,
	type JWTVerifyGetKey,
	jwtVerify,
} from "jose";

// Verification of the Cloudflare Access JWT (`Cf-Access-Jwt-Assertion` or the `CF_Authorization` cookie): signature
// against the team's JWKS, issuer = the team, audience = the application's tag, expiry with 60 s of clock tolerance,
// RS256 only (never `none`, never HS*). The JWKS is cached by `jose` and fetched again when a token names an unknown
// key id, at most once per cooldown, so a rotation is picked up and a flood of bogus key ids is not passed on.

export type JwtErrorCode =
	| "missing"
	| "malformed"
	| "bad_signature"
	| "wrong_audience"
	| "wrong_issuer"
	| "expired"
	| "bad_algorithm"
	/** The team's keys could not be fetched and none that are young enough are kept. */
	| "keys_unreachable"
	/** A valid pass of another kind than the one asked for. */
	| "wrong_type";

export class JwtError extends Error {
	constructor(
		readonly code: JwtErrorCode,
		message: string,
	) {
		super(message);
		this.name = "JwtError";
	}
}

export interface AccessIdentity {
	/** Empty for a service token, which stands for no person. */
	subject: string;
	/** Empty when the pass names no e-mail address. */
	email: string;
	expiresAt: number;
	/** The claim `type` (`app` for a pass of an application); empty when there is none. */
	type: string;
}

export interface JwtVerifier {
	verify(token: string, expectedAudience: string): Promise<AccessIdentity>;
	/** Whether the JWKS can be fetched and has a key (the panel gate needs it before publishing). */
	probe(): Promise<boolean>;
}

/** Cloudflare Access signs with RS256. Nothing else is accepted. */
const ALLOWED_ALGORITHMS = ["RS256"];

export const accessCertsUrl = (teamDomain: string) =>
	`https://${teamDomain}/cdn-cgi/access/certs`;

export interface JwtVerifierOptions {
	/** `<team>.cloudflareaccess.com`. */
	teamDomain: string;
	/** Replaces the JWKS URL (tests; the caller only passes it when NEO_CLOUDFLARE_API is not the default). */
	certsUrl?: string;
	/** Tests: an in-memory key set. */
	keySet?: JWTVerifyGetKey;
	/** Minimum time between two JWKS fetches caused by an unknown key id. Default 10 s. */
	cooldownMs?: number;
	/** How long a fetched JWKS is used before it is fetched again. Default 10 min. */
	cacheMaxAgeMs?: number;
}

export function createJwtVerifier(options: JwtVerifierOptions): JwtVerifier {
	const issuer = `https://${options.teamDomain}`;
	const certs = new URL(options.certsUrl ?? accessCertsUrl(options.teamDomain));
	const keys =
		options.keySet ??
		createRemoteJWKSet(certs, {
			cooldownDuration: options.cooldownMs ?? 10_000,
			cacheMaxAge: options.cacheMaxAgeMs ?? 600_000,
			timeoutDuration: 5_000,
		});
	// jose reports a failed fetch in several ways; "the set has no such key" is the one answer that is not a failed fetch
	const keySet: JWTVerifyGetKey = async (header, token) => {
		try {
			return await keys(header, token);
		} catch (error) {
			if (
				error instanceof errors.JWKSNoMatchingKey ||
				error instanceof errors.JWKSMultipleMatchingKeys
			)
				throw error;
			throw new JwtError(
				"keys_unreachable",
				"the team's keys could not be fetched",
			);
		}
	};

	return {
		async verify(token, expectedAudience) {
			if (!token) throw new JwtError("missing", "no Access token presented");
			// An empty expected audience must never match anything: fail closed.
			if (!expectedAudience)
				throw new JwtError(
					"wrong_audience",
					"no expected audience was provided",
				);
			try {
				const { payload } = await jwtVerify(token, keySet, {
					issuer,
					audience: expectedAudience,
					algorithms: ALLOWED_ALGORITHMS,
					requiredClaims: ["exp"],
					clockTolerance: 60,
				});
				const subject = payload.sub ?? "";
				// only a service token stands for nobody: it names itself instead
				if (!subject && typeof payload.common_name !== "string")
					throw new JwtError("malformed", "token has no subject");
				const email = typeof payload.email === "string" ? payload.email : "";
				return {
					subject,
					email,
					expiresAt: (payload.exp as number) * 1000,
					type: typeof payload.type === "string" ? payload.type : "",
				};
			} catch (error) {
				throw toJwtError(error);
			}
		},
		async probe() {
			try {
				const response = await fetch(certs, {
					signal: AbortSignal.timeout(5_000),
					redirect: "error",
				});
				if (!response.ok) return false;
				const body = (await response.json()) as { keys?: unknown[] };
				return Array.isArray(body.keys) && body.keys.length > 0;
			} catch {
				return false;
			}
		},
	};
}

/** Maps a jose failure to a code without putting the token, the audience or the issuer into the message. */
function toJwtError(error: unknown): JwtError {
	if (error instanceof JwtError) return error;
	if (error instanceof errors.JWTExpired)
		return new JwtError("expired", "token is expired");
	if (error instanceof errors.JWTClaimValidationFailed) {
		if (error.claim === "aud")
			return new JwtError("wrong_audience", "token audience does not match");
		if (error.claim === "iss")
			return new JwtError("wrong_issuer", "token issuer does not match");
		if (error.claim === "exp" || error.claim === "nbf")
			return new JwtError("expired", "token is not valid now");
		return new JwtError("malformed", "token failed claim validation");
	}
	if (error instanceof errors.JOSEAlgNotAllowed)
		return new JwtError("bad_algorithm", "token algorithm is not permitted");
	if (
		error instanceof errors.JWSSignatureVerificationFailed ||
		error instanceof errors.JWKSNoMatchingKey ||
		error instanceof errors.JWKSMultipleMatchingKeys
	)
		return new JwtError("bad_signature", "token signature did not verify");
	if (error instanceof errors.JWTInvalid || error instanceof errors.JWSInvalid)
		return new JwtError("malformed", "token is malformed");
	return new JwtError("bad_signature", "token could not be verified");
}

/**
 * Split a `Cookie` header into name/value pairs, unquoting RFC 6265 quoted values. Never matches a cookie whose name
 * merely ends with the target name (`XCF_Authorization`).
 */
function readCookie(cookieHeader: string, name: string): string | null {
	for (const part of cookieHeader.split(";")) {
		const eq = part.indexOf("=");
		if (eq === -1) continue;
		if (part.slice(0, eq).trim() !== name) continue;
		let value = part.slice(eq + 1).trim();
		if (value.length >= 2 && value.startsWith('"') && value.endsWith('"'))
			value = value.slice(1, -1);
		if (value.length === 0) continue;
		return value;
	}
	return null;
}

/** The Access token of a request: the header Cloudflare adds, else the `CF_Authorization` cookie. */
export function extractAccessToken(
	headers: Record<string, string | string[] | undefined>,
): string | null {
	const assertion = headers["cf-access-jwt-assertion"];
	if (Array.isArray(assertion)) return null;
	if (typeof assertion === "string" && assertion.length > 0) return assertion;
	const cookie = headers.cookie;
	if (typeof cookie !== "string") return null;
	return readCookie(cookie, "CF_Authorization");
}
