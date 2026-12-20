import { createHmac, timingSafeEqual } from "node:crypto";

export type WebhookProvider = "github" | "gitea" | "gitlab";

export type WebhookVerdict =
	| {
			ok: true;
			provider: WebhookProvider;
			deliveryId: string | null;
			ref: string | null;
			/** GitHub's `X-GitHub-Event: ping` (the "Recent deliveries" test button). */
			ping: boolean;
	  }
	| { ok: false };

type Headers = Record<string, string | string[] | undefined>;

const header = (headers: Headers, name: string): string | undefined => {
	const v = headers[name];
	return Array.isArray(v) ? v[0] : v;
};

const DELIVERY = /^[A-Za-z0-9._:-]{1,100}$/;

/** Constant-time compare of two byte strings of any length (a different length still costs one full compare). */
function sameBytes(a: Buffer, b: Buffer): boolean {
	if (a.length !== b.length) {
		timingSafeEqual(a, a);
		return false;
	}
	return timingSafeEqual(a, b);
}

const hexBytes = (text: string): Buffer =>
	/^[0-9a-fA-F]{64}$/.test(text) ? Buffer.from(text, "hex") : Buffer.alloc(0);

/** `ref` of a push payload, parsed only AFTER the signature held. Anything unexpected is null. */
function refOf(rawBody: Buffer): string | null {
	try {
		const body: unknown = JSON.parse(rawBody.toString("utf8"));
		if (body && typeof body === "object" && "ref" in body) {
			const ref = (body as { ref: unknown }).ref;
			return typeof ref === "string" && ref.length <= 300 ? ref : null;
		}
	} catch {
		// not JSON: a verified delivery without a ref is ignored by the caller
	}
	return null;
}

/**
 * Verifies a webhook over the RAW body before anything is parsed (D14), in constant time: GitHub
 * `X-Hub-Signature-256: sha256=<hex>`, Gitea/Forgejo `X-Gitea-Signature: <hex>` (or `X-Forgejo-Signature`), GitLab
 * `X-Gitlab-Token: <secret>`. The payload's commit id is never returned: a deploy fetches the head itself.
 */
export function verifyWebhook(
	headers: Headers,
	rawBody: Buffer,
	secret: string,
): WebhookVerdict {
	const mac = createHmac("sha256", secret).update(rawBody).digest();
	const github = header(headers, "x-hub-signature-256");
	const gitea =
		header(headers, "x-gitea-signature") ??
		header(headers, "x-forgejo-signature");
	const gitlab = header(headers, "x-gitlab-token");
	let provider: WebhookProvider | null = null;
	let ok = false;
	if (github !== undefined) {
		provider = "github";
		ok = sameBytes(
			mac,
			github.startsWith("sha256=")
				? hexBytes(github.slice(7))
				: Buffer.alloc(0),
		);
	} else if (gitea !== undefined) {
		provider = "gitea";
		ok = sameBytes(mac, hexBytes(gitea));
	} else if (gitlab !== undefined) {
		provider = "gitlab";
		// Both sides are hashed first: the compare is over equal lengths and does not leak the secret's length.
		ok = sameBytes(
			createHmac("sha256", "neo-gitlab").update(gitlab).digest(),
			createHmac("sha256", "neo-gitlab").update(secret).digest(),
		);
	}
	if (!provider || !ok) return { ok: false };
	const rawDelivery =
		header(headers, "x-github-delivery") ??
		header(headers, "x-gitea-delivery") ??
		header(headers, "x-gitlab-event-uuid") ??
		null;
	return {
		ok: true,
		provider,
		deliveryId: rawDelivery && DELIVERY.test(rawDelivery) ? rawDelivery : null,
		ref: refOf(rawBody),
		ping: provider === "github" && header(headers, "x-github-event") === "ping",
	};
}

/** What a verification against an unknown hook id costs: the same HMAC work as a real one. */
export const DUMMY_SECRET = "neo-webhook-dummy-secret-for-unknown-hook-ids";
