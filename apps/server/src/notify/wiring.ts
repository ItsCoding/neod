import { request as httpRequest } from "node:http";
import { hostname } from "node:os";
import type { Db } from "../db/open.js";
import type { SecretStore } from "../secrets/store.js";
import { NotifyService } from "./service.js";
import { ehloNameOf } from "./smtp.js";
import { NotifyStore } from "./store.js";
import { DEFAULT_VAPID_SUBJECT, type PushPost, postHttps } from "./webpush.js";

export interface NotifyWiring {
	db: Db;
	secrets: SecretStore;
	clock: () => number;
	/** The exact origins the panel answers on (`NEO_ORIGINS`); the first https one is put into mails and the VAPID subject. */
	origins: string[];
	/**
	 * The mock host of the e2e specs only: a fake push service on this origin (`http://127.0.0.1:<port>`) is let through the allowlist
	 * and reached over plain http. A real host never sets it.
	 */
	mockPushOrigin?: string | undefined;
	onError?: (what: string, error: unknown) => void;
}

/** One request over plain http, for the mock host's fake push service only. */
const postHttp: PushPost = (url, headers, body) =>
	new Promise((resolve, reject) => {
		const req = httpRequest(
			url,
			{
				method: "POST",
				headers: { ...headers, "Content-Length": String(body.length) },
				timeout: 5000,
			},
			(res) => {
				res.resume();
				res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
			},
		);
		req.on("timeout", () => req.destroy(new Error("timeout")));
		req.on("error", reject);
		req.end(body);
	});

/** The notification service of this host. */
export function createNotify(w: NotifyWiring): NotifyService {
	const base = w.origins.find((o) => o.startsWith("https://")) ?? w.origins[0];
	const mock = w.mockPushOrigin;
	return new NotifyService({
		store: new NotifyStore(w.db, w.clock),
		secrets: w.secrets,
		clock: w.clock,
		...(base ? { baseUrl: () => base } : {}),
		// The VAPID `sub` is a way for a push service to reach whoever runs this neo: the panel's own https address.
		subject: () =>
			base?.startsWith("https://") ? base : DEFAULT_VAPID_SUBJECT,
		ehloName: () => ehloNameOf(hostname()),
		...(mock ? { allow: { extraOrigin: mock } } : {}),
		post: mock
			? (url, headers, body) =>
					url.origin === mock
						? postHttp(url, headers, body)
						: postHttps(url, headers, body)
			: postHttps,
		...(w.onError ? { onError: w.onError } : {}),
	});
}
