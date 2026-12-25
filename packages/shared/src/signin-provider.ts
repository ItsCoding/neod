import { z } from "zod";

// Sign in from outside (`app-login.provider`): the public part (`neo-signin-public`) has no database and no network, and
// asks neod over one unix socket. These are the bodies and answers of those calls, which both sides check.

/** The id of a client, a person, a record or a sign-in in progress. Nothing else is put into an address of a call. */
export const SIGNIN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const Id = z.string().regex(SIGNIN_ID);
const Members = z.record(z.string(), z.unknown());

/** A visitor's address, for the activity log and for counting what one network does. */
const Address = z
	.string()
	.max(45)
	.regex(/^[0-9A-Fa-f:.]+$/);

/** The records neod keeps for the provider. Everything else, and everything of nobody, stays in the public part. */
export const RECORD_MODELS = [
	"Session",
	"Grant",
	"AuthorizationCode",
	"AccessToken",
] as const;
export const RecordModel = z.enum(RECORD_MODELS);
export type RecordModel = z.infer<typeof RecordModel>;

/** `GET /config`: the public name and the private signing keys, the signing one first. */
export const SignInConfig = z.strictObject({
	hostname: z.string().min(1).max(253),
	rpId: z.string().min(1).max(253),
	/** Changes when the public part has to start anew with what is here. */
	version: z.string().min(1).max(200),
	keys: z.array(Members).min(1),
	/** The ids of the registered apps. They are no secret: every sign-in address carries one. */
	clients: z.array(Id).max(20),
});
export type SignInConfig = z.infer<typeof SignInConfig>;

/** An address neod sends a browser back to: https, written exactly as a browser writes it, so it is matched as it is. */
export const RedirectUri = z
	.string()
	.max(2000)
	.refine((value) => {
		let url: URL;
		try {
			url = new URL(value);
		} catch {
			return false;
		}
		return (
			url.protocol === "https:" &&
			url.href === value &&
			!url.username &&
			!url.password &&
			!url.hostname.endsWith(".") &&
			!value.includes("#") &&
			!value.includes("*")
		);
	}, "an https address as a browser writes it, with no user, fragment or *");

/** An app the owner registers. */
export const OidcClientInput = z.strictObject({
	name: z.string().trim().min(1).max(60),
	redirectUris: z.array(RedirectUri).min(1).max(5),
});
export type OidcClientInput = z.infer<typeof OidcClientInput>;

/** `GET /client/:id`. */
export const ProviderClient = z.strictObject({
	client_id: Id,
	client_secret: z.string().min(1),
	client_name: z.string(),
	redirect_uris: z.array(z.string()).min(1),
});
export type ProviderClient = z.infer<typeof ProviderClient>;

/** `GET /account/:sub`, with `?client=` only when the person may use that app. */
export const SignInAccount = z.strictObject({
	sub: Id,
	email: z.string().min(1),
	name: z.string(),
	preferred_username: z.string(),
	groups: z.array(z.string()),
	/** Seconds: a passkey sign-in from this time or before is over, after a sign-out or a removed passkey. */
	endedAt: z.number().int().optional(),
});
export type SignInAccount = z.infer<typeof SignInAccount>;

/** `PUT /record/:model/:id`; 204, or 429 when neod holds as many as it takes. */
export const RecordPut = z.strictObject({
	payload: Members,
	expiresIn: z.number().int().positive(),
});
export type RecordPut = z.infer<typeof RecordPut>;

/** `GET /record/:model/:id` and `GET /record/:model/by-uid/:uid`. */
export const RecordReply = z.strictObject({ payload: Members });

/** `POST /passkey/options`. */
export const PasskeyOptionsAsk = z.strictObject({
	interaction: Id,
	ip: Address.optional(),
});
export type PasskeyOptionsAsk = z.infer<typeof PasskeyOptionsAsk>;
export const PasskeyOptionsReply = z.strictObject({ options: Members });

/** `POST /passkey/verify`: 200 with the person, or 403 with why not. */
export const PasskeyVerifyAsk = z.strictObject({
	interaction: Id,
	client: Id,
	response: Members,
	ip: Address.optional(),
});
export type PasskeyVerifyAsk = z.infer<typeof PasskeyVerifyAsk>;
export const PasskeyVerifyReply = z.strictObject({ sub: Id });
export const SIGNIN_REFUSALS = [
	"passkey",
	"no-access",
	"off",
	"no-email",
] as const;
export const PasskeyRefusal = z.strictObject({
	reason: z.enum(SIGNIN_REFUSALS),
});
export type PasskeyRefusal = z.infer<typeof PasskeyRefusal>;

/** `POST /signed-in`: an app was given a code, also without a passkey (single sign-on); 204. */
export const SignedIn = z.strictObject({
	sub: Id,
	client: Id,
	ip: Address.optional(),
});
export type SignedIn = z.infer<typeof SignedIn>;

/** `POST /event`: what neod writes into its audit, without any detail of a request. */
export const SIGNIN_EVENTS = [
	"limit-authorize",
	"limit-passkey",
	"limit-requests",
	"client-secret",
	"server-error",
] as const;
export const SignInEvent = z.strictObject({
	reason: z.enum(SIGNIN_EVENTS),
	client: Id.optional(),
});
export type SignInEvent = z.infer<typeof SignInEvent>;

/** The most a request body may be, on the socket and at the public address. */
export const SIGNIN_BODY_LIMIT = 16 * 1024;

/** Said beside giving out the Cloudflare app: the rights of neod end at Cloudflare's door. */
export const CLOUDFLARE_DECIDES =
	"Who may open which address is then decided by your policies at Cloudflare, not by neod. Write none that lets in anybody who signed in this way.";
