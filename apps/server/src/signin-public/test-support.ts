// For the tests of the public sign-in: a provider on a loopback port with everything in memory, two apps, two people,
// and a browser that keeps its cookies. The page a person would sign in on is a stand-in: `?as=<sub>` signs that person in.
import { createHash, randomBytes } from "node:crypto";
import {
	createServer,
	request as httpRequest,
	type IncomingHttpHeaders,
} from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair } from "jose";
import type { AdapterFactory, AdapterPayload, JWK } from "oidc-provider";
import { createSignInProvider, type SignInAccount } from "./provider.js";

export const HOST = "signin.example.com";
export const ISSUER = `https://${HOST}`;
export const SCOPE = "openid email profile groups";

export interface TestClient {
	client_id: string;
	client_secret: string;
	redirect_uris: string[];
}
const client = (name: string): TestClient => ({
	client_id: `app-${name}`,
	client_secret: `secret-of-app-${name}-0123456789abcdef`,
	redirect_uris: [`https://${name}.example.com/callback`],
});
export const ONE = client("one");
export const TWO = client("two");

export const SAM: SignInAccount = {
	sub: "person-sam",
	email: "sam@example.com",
	name: "Sam Example",
	preferred_username: "sam",
	groups: ["owner"],
};
export const ROBIN: SignInAccount = {
	sub: "person-robin",
	email: "robin@example.com",
	name: "Robin Example",
	preferred_username: "robin",
	groups: ["guest"],
};

/** A private RS256 key as the provider takes it. */
export async function testKey(kid: string): Promise<JWK> {
	const { privateKey } = await generateKeyPair("RS256", {
		modulusLength: 2048,
		extractable: true,
	});
	return {
		...(await exportJWK(privateKey)),
		kid,
		use: "sig",
		alg: "RS256",
	} as JWK;
}

export function memoryAdapter(clients: readonly TestClient[]): AdapterFactory {
	const stores = new Map<
		string,
		Map<string, { payload: AdapterPayload; until: number }>
	>();
	const store = (name: string) => {
		const found = stores.get(name) ?? new Map();
		stores.set(name, found);
		return found;
	};
	return (name) => {
		const rows = store(name);
		const read = (id: string) => {
			const row = rows.get(id);
			return row && row.until > Date.now() ? row.payload : undefined;
		};
		return {
			async upsert(id, payload, expiresIn = 3600) {
				rows.set(id, { payload, until: Date.now() + expiresIn * 1000 });
			},
			async find(id) {
				if (name !== "Client") return read(id);
				return clients.find((c) => c.client_id === id) as
					| AdapterPayload
					| undefined;
			},
			async findByUid(uid) {
				const id = [...rows].find(([, r]) => r.payload.uid === uid)?.[0];
				return id === undefined ? undefined : read(id);
			},
			async findByUserCode() {
				return undefined;
			},
			async consume(id) {
				const payload = read(id);
				if (payload) payload.consumed = Math.floor(Date.now() / 1000);
			},
			async destroy(id) {
				rows.delete(id);
			},
			async revokeByGrantId(grantId) {
				for (const all of stores.values())
					for (const [id, row] of all)
						if (row.payload.grantId === grantId) all.delete(id);
			},
		};
	};
}

export interface Answer {
	status: number;
	headers: IncomingHttpHeaders;
	body: string;
	/** `Location`, when there is one. */
	location: string | null;
}

/** A browser on the provider's one name: what Caddy and the tunnel would set, and cookies by name and path. */
export function createBrowser(port: number) {
	const jar = new Map<string, { name: string; path: string; value: string }>();
	const send = (
		method: string,
		path: string,
		headers: Record<string, string> = {},
		body?: string,
	) =>
		new Promise<Answer>((resolve, reject) => {
			const url = new URL(path, ISSUER);
			const cookie = [...jar.values()]
				.filter((c) => url.pathname.startsWith(c.path))
				.map((c) => `${c.name}=${c.value}`)
				.join("; ");
			const req = httpRequest(
				{
					host: "127.0.0.1",
					port,
					method,
					path: `${url.pathname}${url.search}`,
					headers: {
						host: HOST,
						"x-forwarded-proto": "https",
						...(cookie ? { cookie } : {}),
						...headers,
					},
				},
				(res) => {
					let text = "";
					res.setEncoding("utf8");
					res.on("data", (chunk) => {
						text += chunk;
					});
					res.on("end", () => {
						for (const line of res.headers["set-cookie"] ?? []) {
							const [pair = "", ...attributes] = line.split(";");
							const at = pair.indexOf("=");
							const name = pair.slice(0, at);
							const value = pair.slice(at + 1);
							const path =
								attributes
									.map((a) => a.trim())
									.find((a) => a.toLowerCase().startsWith("path="))
									?.slice(5) ?? "/";
							if (value === "") jar.delete(`${name} ${path}`);
							else jar.set(`${name} ${path}`, { name, path, value });
						}
						resolve({
							status: res.statusCode ?? 0,
							headers: res.headers,
							body: text,
							location: res.headers.location ?? null,
						});
					});
				},
			);
			req.on("error", reject);
			req.end(body);
		});
	return {
		jar,
		get: (path: string, headers?: Record<string, string>) =>
			send("GET", path, headers),
		form: (
			path: string,
			fields: Record<string, string>,
			headers: Record<string, string> = {},
		) =>
			send(
				"POST",
				path,
				{
					"content-type": "application/x-www-form-urlencoded",
					...headers,
				},
				new URLSearchParams(fields).toString(),
			),
	};
}
export type Browser = ReturnType<typeof createBrowser>;

export const pkce = () => {
	const verifier = randomBytes(32).toString("base64url");
	return {
		verifier,
		challenge: createHash("sha256").update(verifier).digest("base64url"),
	};
};

export const basic = (of: TestClient) => ({
	authorization: `Basic ${Buffer.from(`${of.client_id}:${of.client_secret}`).toString("base64")}`,
});

/** The address an app sends the browser to; a field set to `undefined` is left out. */
export function authorizeUrl(
	of: TestClient,
	challenge: string,
	over: Record<string, string | undefined> = {},
): string {
	const fields = {
		client_id: of.client_id,
		redirect_uri: of.redirect_uris[0],
		response_type: "code",
		scope: SCOPE,
		state: "state-1",
		nonce: "nonce-1",
		code_challenge: challenge,
		code_challenge_method: "S256",
		...over,
	};
	const query = new URLSearchParams();
	for (const [name, value] of Object.entries(fields))
		if (value !== undefined) query.set(name, value);
	return `/authorize?${query}`;
}

/**
 * One visit of an app: to the provider, past the sign-in page when there is one, and back. `asked` is why a page was
 * shown; `back` is the address the browser ends at, null when it stays on a page.
 */
export async function visit(
	browser: Browser,
	url: string,
	as: string,
): Promise<{ asked: string[]; back: URL | null; last: Answer }> {
	const asked: string[] = [];
	let answer = await browser.get(url);
	for (let step = 0; step < 6 && answer.location; step++) {
		const to = new URL(answer.location, ISSUER);
		if (to.origin !== ISSUER) return { asked, back: to, last: answer };
		if (!to.pathname.startsWith("/interaction/")) {
			answer = await browser.get(to.href);
			continue;
		}
		const page = await browser.get(to.href);
		const { reasons } = JSON.parse(page.body) as { reasons: string[] };
		// asked for the same again right after signing in: the browser stays on a page
		if (reasons.some((reason) => asked.includes(reason)))
			return { asked, back: null, last: page };
		asked.push(...reasons);
		answer = await browser.get(`${to.pathname}?as=${as}`);
	}
	const to = answer.location ? new URL(answer.location, ISSUER) : null;
	return { asked, back: to?.origin === ISSUER ? null : to, last: answer };
}

export async function startTestProvider(
	options: { keys?: JWK[]; requirePkce?: boolean } = {},
) {
	const people = new Map([SAM, ROBIN].map((p) => [p.sub, p]));
	/** `<sub> <client id>` of who may not use which app. */
	const denied = new Set<string>();
	const provider = createSignInProvider({
		issuer: ISSUER,
		adapter: memoryAdapter([ONE, TWO]),
		keys: options.keys ?? [await testKey("key-1")],
		cookieKeys: [randomBytes(32).toString("base64url")],
		account: async (sub, clientId) =>
			clientId !== undefined && denied.has(`${sub} ${clientId}`)
				? null
				: (people.get(sub) ?? null),
		...(options.requirePkce === undefined
			? {}
			: { requirePkce: options.requirePkce }),
	});
	const handle = provider.callback();
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", ISSUER);
		if (!url.pathname.startsWith("/interaction/")) return void handle(req, res);
		void (async () => {
			const details = await provider.interactionDetails(req, res);
			const as = url.searchParams.get("as");
			if (as)
				// an app may ask for `prompt=consent`: there is nothing to show for it, so it is finished like the sign-in
				return provider.interactionFinished(
					req,
					res,
					details.prompt.name === "consent"
						? { consent: {} }
						: { login: { accountId: as, amr: ["hwk"], remember: false } },
					{ mergeWithLastSubmission: false },
				);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ reasons: details.prompt.reasons }));
		})().catch(() => {
			res.writeHead(500);
			res.end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		provider,
		port,
		people,
		denied,
		browser: () => createBrowser(port),
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}
export type TestProvider = Awaited<ReturnType<typeof startTestProvider>>;
