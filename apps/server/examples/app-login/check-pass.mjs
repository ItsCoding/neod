// Checks the pass neod gives an app, the request header `X-Neo-Jwt-Assertion`. Needs Node 22 or newer and `jose`.
import { createLocalJWKSet, createRemoteJWKSet, jwtVerify } from "jose";

/**
 * `issuer` is `https://login.<zone>` and `audience` the app's own id, both as `sudo neo app-login show` prints them.
 * `keys` is the key list for an app that cannot fetch it (`sudo neo app-login show --keys`); without it the list is
 * fetched from the sign-in address and kept.
 */
export function createPassCheck({ issuer, audience, keys }) {
	// without these two a pass made for another app, or by somebody else, would be taken
	if (!issuer || !audience) throw new Error("issuer and audience are needed");
	const keySet = keys
		? createLocalJWKSet(keys)
		: createRemoteJWKSet(new URL("/.well-known/jwks.json", issuer));
	return async (token) => {
		if (!token) throw new Error("no pass");
		const { payload } = await jwtVerify(token, keySet, {
			issuer,
			audience,
			typ: "neod-app+jwt",
			algorithms: ["ES256"],
			requiredClaims: ["exp", "sub"],
			clockTolerance: 60,
		});
		return payload;
	};
}
