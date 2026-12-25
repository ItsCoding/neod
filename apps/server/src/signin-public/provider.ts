import { createHash, timingSafeEqual } from "node:crypto";
import Provider, {
	type AdapterFactory,
	interactionPolicy,
	type JWK,
} from "oidc-provider";

// The OpenID provider of the public sign-in. Every setting that decides what is offered is written out here, so that a new
// version of the library cannot switch something on by changing a default: the code flow with PKCE, confidential clients,
// no refresh tokens, no consent screen, and userinfo.

/** How long one passkey sign-in opens further apps, counted from the passkey and never extended. */
export const SSO_MS = 10 * 60_000;

export interface SignInAccount {
	sub: string;
	email: string;
	name: string;
	preferred_username: string;
	groups: string[];
	/** Seconds: a passkey sign-in from this time or before is over. */
	endedAt?: number;
}

export interface ProviderInput {
	/** `https://<hostname>`. */
	issuer: string;
	adapter: AdapterFactory;
	/** Private keys, the one that signs first. */
	keys: JWK[];
	/** Random at every start. */
	cookieKeys: string[];
	/** The person, or null when there is none or, with `clientId`, when they may not use that app. */
	account(
		sub: string,
		clientId: string | undefined,
	): Promise<SignInAccount | null>;
	/** Default true; false only in test harnesses. */
	requirePkce?: boolean;
}

const SCOPES = ["openid", "email", "profile", "groups"];
const COOKIE = { httpOnly: true, secure: true, sameSite: "lax" } as const;

/** The library's policy, with two more reasons to ask for the passkey again. */
function signInPolicy(account: ProviderInput["account"]) {
	const { base, Check } = interactionPolicy;
	const policy = base();
	const login = policy.get("login");
	if (!login) throw new Error("the sign-in policy has no login step");
	login.checks.add(
		new Check("no_access", "this person may not use this app", async (ctx) => {
			const session = ctx.oidc.session;
			if (!session?.accountId) return false;
			const found = await account(session.accountId, ctx.oidc.client?.clientId);
			if (!found) return true;
			// signed out, or a passkey removed, since that passkey was used
			return (
				found.endedAt !== undefined && (session.loginTs ?? 0) <= found.endedAt
			);
		}),
	);
	login.checks.add(
		new Check("too_old", "the sign-in is too old", (ctx) => {
			const session = ctx.oidc.session;
			if (!session?.accountId) return false;
			// a sign-in from the future was made while the clock was ahead
			const age = Date.now() / 1000 - (session.loginTs ?? 0);
			return age < 0 || age > SSO_MS / 1000;
		}),
	);
	return policy;
}

const digest = (text: string) => createHash("sha256").update(text).digest();

/**
 * The library knows one secret an app. neod gives a second one (`client_secret_next`) while it does not know which of the
 * two Cloudflare has, and then that one is right too.
 */
function acceptSecondSecret(provider: Provider): void {
	const model = provider.Client.prototype as unknown as {
		compareClientSecret(actual: string): boolean | Promise<boolean>;
	};
	const compare = model.compareClientSecret;
	model.compareClientSecret = async function (
		this: { client_secret_next?: unknown },
		actual: string,
	) {
		if (await compare.call(this, actual)) return true;
		const next = this.client_secret_next;
		return (
			typeof next === "string" && timingSafeEqual(digest(next), digest(actual))
		);
	};
}

export function createSignInProvider(input: ProviderInput): Provider {
	const off = { enabled: false } as const;
	const provider = new Provider(input.issuer, {
		adapter: input.adapter,
		jwks: { keys: input.keys },
		routes: {
			authorization: "/authorize",
			token: "/token",
			jwks: "/jwks",
			userinfo: "/userinfo",
		},
		responseTypes: ["code"],
		scopes: SCOPES,
		claims: {
			openid: ["sub"],
			email: ["email", "email_verified"],
			profile: ["name", "preferred_username", "groups"],
			groups: ["groups"],
		},
		// the claims are in the ID token too: not every app asks userinfo
		conformIdTokenClaims: false,
		clientAuthMethods: ["client_secret_basic", "client_secret_post"],
		clientDefaults: {
			grant_types: ["authorization_code"],
			response_types: ["code"],
			id_token_signed_response_alg: "RS256",
		},
		enabledJWA: { idTokenSigningAlgValues: ["RS256"] },
		extraClientMetadata: { properties: ["client_secret_next"] },
		allowOmittingSingleRegisteredRedirectUri: false,
		acceptQueryParamAccessTokens: false,
		enableHttpPostMethods: false,
		// `issueRefreshToken` stays the library's own: any other function registers the refresh token grant. Its own
		// issues none, since no app is allowed that grant and `offline_access` is no scope here.
		pkce: { required: () => input.requirePkce ?? true },
		clientBasedCORS: () => false,
		features: {
			userinfo: { enabled: true },
			devInteractions: off,
			dPoP: off,
			pushedAuthorizationRequests: off,
			resourceIndicators: off,
			rpInitiatedLogout: off,
			revocation: off,
			introspection: off,
			registration: off,
			registrationManagement: off,
			requestObjects: off,
			claimsParameter: off,
			deviceFlow: off,
			clientCredentials: off,
			backchannelLogout: off,
		},
		ttl: {
			AuthorizationCode: 60,
			Interaction: 600,
			Session: SSO_MS / 1000,
			Grant: 600,
			AccessToken: 300,
			IdToken: 300,
		},
		cookies: {
			keys: input.cookieKeys,
			names: { session: "__Host-neo_signin" },
			long: { ...COOKIE, path: "/" },
			short: COOKIE,
		},
		renderError(ctx, out) {
			ctx.type = "text/plain";
			ctx.body = `Sign-in refused: ${out.error}`;
		},
		interactions: {
			policy: signInPolicy(input.account),
			url: (_ctx, interaction) => `/interaction/${interaction.uid}`,
		},
		async findAccount(ctx, sub) {
			const found = await input.account(sub, ctx.oidc?.client?.clientId);
			if (!found) return undefined;
			return {
				accountId: sub,
				claims: async () => ({
					sub,
					email: found.email,
					// only the owner of neod writes e-mail addresses
					email_verified: true,
					name: found.name,
					preferred_username: found.preferred_username,
					groups: found.groups,
				}),
			};
		},
		// No consent screen: who may use an app was decided by the owner of neod.
		async loadExistingGrant(ctx) {
			const { session, client, provider, requestParamOIDCScopes } = ctx.oidc;
			const sub = session?.accountId;
			if (!sub || !client || !(await input.account(sub, client.clientId)))
				return undefined;
			const known = session.grantIdFor(client.clientId);
			const old = known ? await provider.Grant.find(known) : undefined;
			const grant =
				old?.accountId === sub && old.clientId === client.clientId
					? old
					: new provider.Grant({ clientId: client.clientId, accountId: sub });
			grant.addOIDCScope([...requestParamOIDCScopes].join(" "));
			await grant.save();
			return grant;
		},
	});
	acceptSecondSecret(provider);
	// TLS ends in front of this service, which only the gateway reaches: what it says about the request holds.
	provider.proxy = true;
	return provider;
}
