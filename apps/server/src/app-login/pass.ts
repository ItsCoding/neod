import { SignJWT } from "jose";
import type { PassPerson } from "./identity.js";
import type { SigningKey } from "./keys.js";

// The pass: a signed statement for one app that says who signed in. Its `typ` and its key are used for nothing else, and
// neod itself takes it nowhere.

export const PASS_HEADER = "X-Neo-Jwt-Assertion";
export const PASS_TYPE = "neod-app+jwt";
export const PASS_TTL_S = 300;
/** `nbf` lies this far back, for an app whose clock is a little behind. */
export const PASS_SKEW_S = 30;

export function signPass(
	key: SigningKey,
	input: {
		person: PassPerson;
		issuer: string;
		audience: string;
		now: number;
	},
): Promise<string> {
	const { person } = input;
	const iat = Math.floor(input.now / 1000);
	return new SignJWT({
		...(person.email ? { email: person.email } : {}),
		preferred_username: person.shortName,
		name: person.name,
		groups: person.groups,
		...(person.via ? { via: person.via } : {}),
	})
		.setProtectedHeader({ alg: "ES256", typ: PASS_TYPE, kid: key.kid })
		.setIssuer(input.issuer)
		.setAudience([input.audience])
		.setSubject(person.id)
		.setIssuedAt(iat)
		.setNotBefore(iat - PASS_SKEW_S)
		.setExpirationTime(iat + PASS_TTL_S)
		.sign(key.key);
}
