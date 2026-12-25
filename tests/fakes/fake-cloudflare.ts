// A fake of the part of the Cloudflare API neo uses, for unit tests and for the real-host tests, where it runs inside
// the dev target:
//   node fake-cloudflare.ts --port 8788 --zone example.test --token <the token it accepts> [--team neo-test] [--idps otp|full]
// The gateway's part (2c 1b.2b): token verify, zones, DNS records. Phase 3 (3.11) adds the account, Cloudflare Tunnel
// (create, token, configurations, connections), Access (applications, policies, organization, identity providers), the
// DNS record `comment`, a per-token scope simulation, and an Access JWT issuer with its JWKS.
// The shapes follow Cloudflare's API: the `result` envelope, the endpoints, and a small in-memory store.
// Only erasable TypeScript syntax and node: imports, so Node 26 runs it as it is.
import {
	createHash,
	createSign,
	generateKeyPairSync,
	type KeyObject,
	randomBytes,
} from "node:crypto";
import { createServer, type Server } from "node:http";

export interface FakeToken {
	/**
	 * Who owns the token. A "user" token (My Profile > API Tokens) verifies at /user/tokens/verify; an "account" token
	 * (Manage account > Account API tokens, `cfat_...`) is unknown there (401) and verifies at
	 * /accounts/<id>/tokens/verify. Default "user".
	 */
	kind?: "user" | "account";
	/** May list the accounts it can see (GET /accounts). Default true. */
	accountRead?: boolean;
	/** `status` of the verify endpoint is "active" or "disabled". */
	active: boolean;
	/** May list zones (Zone:Zone:Read). */
	zoneRead: boolean;
	/** May create and delete DNS records (Zone:DNS:Edit). */
	dnsEdit: boolean;
	/** Account > Cloudflare Tunnel: Edit. */
	tunnelEdit?: boolean;
	/** Account > Access: Apps and Policies: Edit. */
	accessEdit?: boolean;
	/** Account > Access: Organizations, Identity Providers, and Groups: Read. */
	accessOrgRead?: boolean;
	/** Account > Access: Identity Providers: Edit (or the wider one): adds, changes and deletes login methods. */
	idpEdit?: boolean;
}

export interface FakeRecord {
	id: string;
	type: string;
	name: string;
	content: string;
	ttl?: number;
	proxied?: boolean;
	comment?: string;
}

export interface FakeTunnel {
	id: string;
	name: string;
	account_tag: string;
	config_src: string;
	token: string;
	deleted: boolean;
	created_at: string;
	ingress: Array<Record<string, unknown>>;
	/** Number of connections the fake reports (0 = inactive). */
	connections: number;
	/** Cloudflare calls the tunnel degraded (some connections are down) although it has connections. */
	degraded?: boolean;
}

export interface FakeAccessApp {
	id: string;
	aud: string;
	name: string;
	domain: string;
	type: string;
	session_duration: string;
	allowed_idps: string[];
	auto_redirect_to_identity?: boolean;
	self_hosted_domains?: string[];
	destinations?: Array<{ type: string; uri: string }>;
	policies: FakePolicy[];
}

/** An identity provider of the Zero Trust account. `config` is returned by the list, as Cloudflare does (client ids and the like). */
export interface FakeIdp {
	id: string;
	name: string;
	type: string;
	config?: Record<string, unknown>;
}

export interface FakePolicy {
	id: string;
	name: string;
	decision: string;
	include: unknown[];
}

export interface FakeCloudflareOptions {
	port?: number;
	host?: string;
	zones?: string[];
	tokens?: Record<string, Partial<FakeToken>>;
	/** Zero Trust team name: the Access issuer is `https://<team>.cloudflareaccess.com`. Default `neo-test`. */
	team?: string;
	accountName?: string;
	/**
	 * The identity providers of the account: `otp` (default) is only the One-time PIN; `full` adds Microsoft Entra ID and an
	 * OpenID Connect provider (an Authentik); or give the list.
	 */
	idps?:
		| "otp"
		| "full"
		| Array<Pick<FakeIdp, "name" | "type"> & Partial<FakeIdp>>;
}

export interface IssueJwtInput {
	aud: string;
	/** `null`: the claim is left out. */
	email?: string | null;
	sub?: string;
	/** The claim `type`; an identity login and a service token both carry `app`. */
	type?: string;
	/** A service token: `common_name`, an empty `sub` and no `email`. */
	commonName?: string;
	/** Default: the fake's team issuer. */
	iss?: string;
	/** Seconds since the epoch. Default: now + 1 h. */
	exp?: number;
	nbf?: number;
	/** Default: the fake's current key. */
	kid?: string;
	/** Signs with a key the JWKS does not publish. */
	foreignKey?: boolean;
	/** Default RS256; `none` and `HS256` produce the attack tokens a verifier must refuse. */
	alg?: "RS256" | "none" | "HS256";
}

export interface FakeCloudflare {
	/** The value for NEO_CLOUDFLARE_API. */
	api: string;
	/** The value for NEO_CLOUDFLARE_ACCESS_CERTS (the JWKS of the Access issuer). */
	certs: string;
	server: Server;
	accountId: string;
	team: string;
	tokens: Map<string, FakeToken>;
	zones: Map<string, string>;
	records: Map<string, FakeRecord[]>;
	tunnels: Map<string, FakeTunnel>;
	apps: Map<string, FakeAccessApp>;
	/** The identity providers the list endpoint returns (change it to simulate a provider that is added or deleted). */
	idps: FakeIdp[];
	/** Record names whose DELETE answers 500 (an earlier delete that failed). */
	failDelete: Set<string>;
	/** Record names whose POST answers 500 (a CNAME that cannot be created). */
	failCreate: Set<string>;
	/**
	 * Make the next requests with this `METHOD path-prefix` answer 500 (consumed one by one); with `page`, only those that
	 * ask for that page.
	 */
	failNext: Array<{ method: string; path: string; page?: string }>;
	/** The list of Access applications answers its first page whatever `page` asks for. */
	ignorePage: boolean;
	/** As `failNext`, but the call is carried out first: an answer that got lost on the way back. `then` runs after it. */
	failAfter: Array<{ method: string; path: string; then?: () => void }>;
	/** Every record that was ever created, whether or not it was deleted again. */
	created: FakeRecord[];
	requests: Array<{ method: string; path: string; authorization: string }>;
	/** Makes the fake rotate to a new signing key; the old one disappears from the JWKS unless `keepOld`. */
	rotateKey(keepOld?: boolean): string;
	/** Makes the key address answer 500. */
	setCertsDown(down: boolean): void;
	issueJwt(input: IssueJwtInput): string;
	/** Changes the ingress of a tunnel behind neo's back (drift). */
	setConnections(tunnelId: string, count: number): void;
	/**
	 * Changes Cloudflare behind neo's back so that one finding of the health report appears (for the unit tests and for the
	 * e2e specs that exercise the Health card). Everything it does is what an owner could do in the dashboard.
	 */
	provoke(scenario: HealthScenario): void;
	close(): Promise<void>;
}

/** One way to put Cloudflare out of line (`name` is the full public name, for example `blog.example.test`). */
export type HealthScenario =
	| { kind: "dns-missing"; name: string }
	| { kind: "dns-wrong-target"; name: string }
	| { kind: "dns-not-proxied"; name: string }
	/** A record neo did not create. Default: an A record to 192.0.2.1. */
	| { kind: "dns-foreign"; name: string; type?: string; content?: string }
	/** A second, foreign record next to neo's. */
	| { kind: "dns-duplicate"; name: string }
	/** A record neo tagged for a name it holds no row for. */
	| { kind: "dns-orphan"; name: string }
	| { kind: "access-app-missing"; name: string }
	/** An application that is not neo's guards the name (it must not exist yet). */
	| { kind: "access-foreign-app"; name: string; appName?: string }
	| { kind: "access-domain-differs"; name: string }
	/** The session duration, the login methods and the redirect flag change. */
	| { kind: "access-policy-drift"; name: string }
	| {
			kind: "access-policy-too-open";
			name: string;
			how?: "everyone" | "service-token" | "extra-email" | "extra-policy";
	  }
	| { kind: "access-orphan-app"; name: string }
	/**
	 * An application that is not neo's covers part of the name: a path, a wildcard, a `destinations` entry or a
	 * `self_hosted_domains` entry; its policy bypasses the login, lets everyone in, or allows one address.
	 */
	| {
			kind: "access-foreign-scope";
			name: string;
			shape: "path" | "wildcard" | "destinations" | "self-hosted-domains";
			policy?: "bypass" | "everyone" | "emails";
			appName?: string;
	  }
	/** The tunnel's ingress list loses the rule of a name. */
	| { kind: "ingress-missing"; name: string }
	| { kind: "ingress-unexpected"; name: string }
	| { kind: "tunnel-down" }
	/** One connection left, and Cloudflare says degraded. */
	| { kind: "tunnel-degraded" }
	/** The login method with this name leaves the account. */
	| { kind: "idp-gone"; name: string };

const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const b64url = (input: Buffer | string) =>
	Buffer.from(input).toString("base64url");

interface SigningKey {
	kid: string;
	privateKey: KeyObject;
	jwk: Record<string, unknown>;
}

function newKey(): SigningKey {
	const { publicKey, privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
	});
	const kid = hex(8);
	const jwk = {
		...publicKey.export({ format: "jwk" }),
		kid,
		use: "sig",
		alg: "RS256",
	};
	return { kid, privateKey, jwk };
}

export async function startFakeCloudflare(
	opts: FakeCloudflareOptions = {},
): Promise<FakeCloudflare> {
	const zones = new Map<string, string>(); // name -> id
	for (const name of opts.zones ?? ["example.test"]) zones.set(name, hex(16));
	const accountId = hex(16);
	const team = opts.team ?? "neo-test";
	const tokens = new Map<string, FakeToken>();
	for (const [token, flags] of Object.entries(opts.tokens ?? {}))
		tokens.set(token, {
			active: true,
			zoneRead: true,
			dnsEdit: true,
			tunnelEdit: true,
			accessEdit: true,
			accessOrgRead: true,
			idpEdit: true,
			...flags,
		});
	const records = new Map<string, FakeRecord[]>();
	const tunnels = new Map<string, FakeTunnel>();
	const apps = new Map<string, FakeAccessApp>();
	const failDelete = new Set<string>();
	const failCreate = new Set<string>();
	const failNext: FakeCloudflare["failNext"] = [];
	let ignorePage = false;
	const failAfter: FakeCloudflare["failAfter"] = [];
	const created: FakeRecord[] = [];
	const requests: FakeCloudflare["requests"] = [];
	let keys: SigningKey[] = [newKey()];
	const foreign = newKey();
	const otp: FakeIdp = {
		id: hex(16),
		name: "One-time PIN",
		type: "onetimepin",
	};
	const idps: FakeIdp[] =
		opts.idps === undefined || opts.idps === "otp"
			? [otp]
			: opts.idps === "full"
				? [
						otp,
						{
							id: hex(16),
							name: "Microsoft Entra ID",
							type: "azureAD",
							config: {
								client_id: "fake-entra-client",
								directory_id: "fake-tenant",
							},
						},
						{
							id: hex(16),
							name: "Authentik",
							type: "oidc",
							config: {
								client_id: "fake-authentik-client",
								auth_url: "https://auth.example.test/authorize",
							},
						},
					]
				: opts.idps.map((i) => ({ id: hex(16), ...i }));

	let certsDown = false;
	const issueJwt = (input: IssueJwtInput): string => {
		const now = Math.floor(Date.now() / 1000);
		const key = input.foreignKey ? foreign : (keys[0] as SigningKey);
		const alg = input.alg ?? "RS256";
		const header = { alg, typ: "JWT", kid: input.kid ?? key.kid };
		const service = input.commonName !== undefined;
		const email =
			input.email === undefined ? "owner@example.test" : input.email;
		const payload = {
			aud: [input.aud],
			type: input.type ?? "app",
			...(service || email === null ? {} : { email }),
			...(service ? { common_name: input.commonName } : {}),
			sub: input.sub ?? (service ? "" : "fake-user-1"),
			iss: input.iss ?? `https://${team}.cloudflareaccess.com`,
			iat: now,
			exp: input.exp ?? now + 3600,
			...(input.nbf === undefined ? {} : { nbf: input.nbf }),
		};
		const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
		if (alg === "none") return `${signingInput}.`;
		if (alg === "HS256") {
			// An attacker who signs with the public key as the HMAC secret: the classic confusion attack.
			const secret = JSON.stringify(key.jwk);
			return `${signingInput}.${createHash("sha256")
				.update(secret + signingInput)
				.digest("base64url")}`;
		}
		const sign = createSign("RSA-SHA256");
		sign.update(signingInput);
		return `${signingInput}.${sign.sign(key.privateKey).toString("base64url")}`;
	};

	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			const url = new URL(req.url ?? "/", "http://fake");
			const authorization = String(req.headers.authorization ?? "");
			requests.push({
				method: req.method ?? "",
				path: req.url ?? "",
				authorization,
			});
			let lost = false;
			const send = (
				status: number,
				result: unknown,
				success = status < 400,
				message = "request failed",
			) => {
				if (lost) {
					lost = false;
					return send(500, null, false, "internal error");
				}
				res.writeHead(status, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						success,
						errors: success ? [] : [{ code: status * 10, message }],
						messages: [],
						result,
					}),
				);
			};
			const method = req.method ?? "GET";
			// ---- Access issuer (no token): the JWKS and a helper to issue test tokens ----
			if (method === "GET" && url.pathname === "/__fake/access/certs") {
				if (certsDown) return send(500, null);
				res.writeHead(200, { "content-type": "application/json" });
				return res.end(JSON.stringify({ keys: keys.map((k) => k.jwk) }));
			}
			if (method === "POST" && url.pathname === "/__fake/issue-jwt") {
				const input = JSON.parse(body || "{}") as IssueJwtInput;
				res.writeHead(200, { "content-type": "application/json" });
				return res.end(JSON.stringify({ token: issueJwt(input) }));
			}
			const failure = failNext.findIndex(
				(f) =>
					f.method === method &&
					url.pathname.includes(f.path) &&
					(f.page === undefined || f.page === url.searchParams.get("page")),
			);
			if (failure >= 0) {
				failNext.splice(failure, 1);
				return send(500, null, false, "internal error");
			}
			const after = failAfter.findIndex(
				(f) => f.method === method && url.pathname.includes(f.path),
			);
			if (after >= 0) {
				const then = failAfter.splice(after, 1)[0]?.then;
				lost = true;
				if (then) res.once("finish", then);
			}
			const token = tokens.get(authorization.replace(/^Bearer /, ""));
			const path = url.pathname.replace(/^\/client\/v4/, "");
			if (!token) return send(401, null, false, "Invalid API Token");
			if (method === "GET" && path === "/user/tokens/verify") {
				// An account-owned token is not a user token: the real endpoint answers 401 for it.
				if (token.kind === "account")
					return send(401, null, false, "Invalid API Token");
				return send(200, {
					id: hex(16),
					status: token.active ? "active" : "disabled",
				});
			}
			const accountVerify = /^\/accounts\/([a-f0-9]+)\/tokens\/verify$/.exec(
				path,
			);
			if (method === "GET" && accountVerify) {
				if (token.kind !== "account" || accountVerify[1] !== accountId)
					return send(403, null, false, "Authentication error");
				return send(200, {
					id: hex(16),
					status: token.active ? "active" : "disabled",
				});
			}
			if (!token.active) return send(401, null, false, "Invalid API Token");
			const denied = () => send(403, null, false, "Authentication error");
			const json = () => JSON.parse(body || "{}") as Record<string, unknown>;

			// ---- zones and DNS records ----
			if (method === "GET" && path === "/zones") {
				if (!token.zoneRead) return denied();
				const name = url.searchParams.get("name");
				const found = [...zones].filter(([n]) => !name || n === name);
				return send(
					200,
					found.map(([n, id]) => ({ id, name: n })),
				);
			}
			const dns = /^\/zones\/([a-f0-9]+)\/dns_records(?:\/([a-f0-9]+))?$/.exec(
				path,
			);
			if (dns && [...zones.values()].includes(dns[1] as string)) {
				const zoneId = dns[1] as string;
				const list = records.get(zoneId) ?? [];
				records.set(zoneId, list);
				if (method === "GET") {
					if (!token.dnsEdit) return denied();
					const prefix = url.searchParams.get("name.startswith") ?? "";
					const type = url.searchParams.get("type");
					const exact = url.searchParams.get("name");
					const commentPrefix = url.searchParams.get("comment.startswith");
					return send(
						200,
						list.filter(
							(r) =>
								(!type || r.type === type) &&
								r.name.startsWith(prefix) &&
								(exact === null || r.name === exact) &&
								(commentPrefix === null ||
									(r.comment ?? "").startsWith(commentPrefix)),
						),
					);
				}
				if (!token.dnsEdit) return denied();
				if (method === "POST") {
					const input = json() as Partial<FakeRecord>;
					if (failCreate.has(String(input.name)))
						return send(500, null, false, "could not create the record");
					const record: FakeRecord = {
						id: hex(16),
						type: String(input.type),
						name: String(input.name),
						content: String(input.content),
						ttl: input.ttl,
						proxied: input.proxied,
						comment: input.comment,
					};
					list.push(record);
					created.push(record);
					return send(200, record);
				}
				if ((method === "PUT" || method === "PATCH") && dns[2]) {
					const existing = list.find((r) => r.id === dns[2]);
					if (!existing) return send(404, null, false, "record not found");
					const input = json() as Partial<FakeRecord>;
					existing.content = String(input.content ?? existing.content);
					existing.ttl = input.ttl;
					existing.proxied = input.proxied;
					if (input.comment !== undefined) existing.comment = input.comment;
					return send(200, existing);
				}
				if (method === "DELETE" && dns[2]) {
					const index = list.findIndex((r) => r.id === dns[2]);
					if (index < 0) return send(404, null, false, "record not found");
					if (failDelete.has(list[index]?.name ?? ""))
						return send(500, null, false, "could not delete the record");
					list.splice(index, 1);
					return send(200, { id: dns[2] });
				}
			}

			// ---- accounts ----
			if (method === "GET" && path === "/accounts") {
				if (token.accountRead === false) return denied();
				return send(200, [
					{ id: accountId, name: opts.accountName ?? "Fake account" },
				]);
			}
			const account = /^\/accounts\/([a-f0-9]+)(\/.*)$/.exec(path);
			if (!account || account[1] !== accountId)
				return send(404, null, false, "not found");
			const sub = account[2] as string;

			// ---- Cloudflare Tunnel ----
			if (sub === "/cfd_tunnel" || sub.startsWith("/cfd_tunnel/")) {
				if (token.tunnelEdit === false) return denied();
				if (sub === "/cfd_tunnel" && method === "GET") {
					const name = url.searchParams.get("name");
					return send(
						200,
						[...tunnels.values()]
							.filter((t) => !t.deleted && (!name || t.name === name))
							.map(publicTunnel),
					);
				}
				if (sub === "/cfd_tunnel" && method === "POST") {
					const input = json();
					if (typeof input.name !== "string" || input.name === "")
						return send(400, null, false, "name is required");
					const tunnelId = [hex(4), hex(2), hex(2), hex(2), hex(6)].join("-");
					const tunnel: FakeTunnel = {
						id: tunnelId,
						name: input.name,
						account_tag: accountId,
						config_src: String(input.config_src ?? "local"),
						// the shape cloudflared parses: standard base64 of {a: account, t: tunnel uuid, s: base64 secret}
						token: Buffer.from(
							JSON.stringify({
								a: accountId,
								t: tunnelId,
								s: randomBytes(32).toString("base64"),
							}),
						).toString("base64"),
						deleted: false,
						created_at: new Date().toISOString(),
						ingress: [],
						connections: 0,
					};
					tunnels.set(tunnel.id, tunnel);
					return send(200, publicTunnel(tunnel));
				}
				const t =
					/^\/cfd_tunnel\/([a-f0-9-]+)(?:\/(token|configurations|connections))?$/.exec(
						sub,
					);
				const tunnel = t ? tunnels.get(t[1] as string) : undefined;
				if (!t || !tunnel || tunnel.deleted)
					return send(404, null, false, "tunnel not found");
				if (!t[2] && method === "GET") return send(200, publicTunnel(tunnel));
				if (!t[2] && method === "DELETE") {
					if (tunnel.connections > 0)
						return send(400, null, false, "tunnel has active connections");
					tunnel.deleted = true;
					return send(200, publicTunnel(tunnel));
				}
				if (t[2] === "token" && method === "GET")
					return send(200, tunnel.token);
				if (t[2] === "configurations" && method === "GET")
					return send(200, {
						tunnel_id: tunnel.id,
						config: { ingress: tunnel.ingress },
					});
				if (t[2] === "configurations" && method === "PUT") {
					const config = json().config as { ingress?: unknown } | undefined;
					if (!Array.isArray(config?.ingress))
						return send(400, null, false, "config.ingress is required");
					const last = config.ingress[config.ingress.length - 1] as
						| Record<string, unknown>
						| undefined;
					if (!last || last.hostname !== undefined)
						return send(
							400,
							null,
							false,
							"The last ingress rule must be a catch-all rule",
						);
					tunnel.ingress = config.ingress as Array<Record<string, unknown>>;
					return send(200, {
						tunnel_id: tunnel.id,
						config: { ingress: tunnel.ingress },
					});
				}
				if (t[2] === "connections" && method === "GET")
					return send(
						200,
						tunnel.connections === 0
							? []
							: [
									{
										id: hex(16),
										version: "2025.11.1",
										run_at: tunnel.created_at,
										conns: Array.from({ length: tunnel.connections }, () => ({
											id: hex(16),
											colo_name: "AMS",
											opened_at: new Date().toISOString(),
											is_pending_reconnect: false,
										})),
									},
								],
					);
			}

			// ---- Access ----
			if (sub === "/access/organizations" && method === "GET") {
				if (token.accessOrgRead === false) return denied();
				return send(200, {
					name: team,
					auth_domain: `${team}.cloudflareaccess.com`,
					session_duration: "24h",
				});
			}
			if (sub === "/access/identity_providers" && method === "GET") {
				if (token.accessOrgRead === false) return denied();
				return send(200, idps);
			}
			if (
				sub === "/access/identity_providers" ||
				sub.startsWith("/access/identity_providers/")
			) {
				const id = sub.split("/")[3];
				const at = idps.findIndex((i) => i.id === id);
				if (method === "GET") {
					if (token.accessOrgRead === false) return denied();
				} else if (token.idpEdit === false) return denied();
				if (id !== undefined && at < 0)
					return send(404, null, false, "identity provider not found");
				if (method === "GET") return send(200, idps[at]);
				if (method === "DELETE" && id !== undefined) {
					idps.splice(at, 1);
					return send(200, { id });
				}
				// PUT replaces what is there: a field that is left out is gone.
				const input = json();
				const entry: FakeIdp = {
					id: id ?? hex(16),
					name: String(input.name),
					type: String(input.type),
					config: input.config as Record<string, unknown>,
				};
				if (method === "PUT" && id !== undefined) idps[at] = entry;
				else if (method === "POST" && id === undefined) idps.push(entry);
				else return send(405, null, false, "method not allowed");
				return send(method === "POST" ? 201 : 200, entry);
			}
			if (sub === "/access/apps" || sub.startsWith("/access/apps/")) {
				if (token.accessEdit === false) return denied();
				if (sub === "/access/apps" && method === "GET") {
					const domain = url.searchParams.get("domain");
					const found = [...apps.values()].filter(
						(a) => !domain || a.domain === domain,
					);
					const size = Number(url.searchParams.get("per_page") ?? 0);
					if (!size) return send(200, found);
					const page = ignorePage
						? 1
						: Number(url.searchParams.get("page") ?? 1);
					return send(200, found.slice((page - 1) * size, page * size));
				}
				if (sub === "/access/apps" && method === "POST") {
					const input = json();
					if (typeof input.domain !== "string" || input.domain === "")
						return send(400, null, false, "domain is required");
					if ([...apps.values()].some((a) => a.domain === input.domain))
						return send(
							409,
							null,
							false,
							"an application for this domain exists",
						);
					const app: FakeAccessApp = {
						id: [hex(4), hex(2), hex(2), hex(2), hex(6)].join("-"),
						aud: hex(32),
						name: String(input.name ?? input.domain),
						domain: input.domain,
						type: String(input.type ?? "self_hosted"),
						session_duration: String(input.session_duration ?? "24h"),
						allowed_idps: Array.isArray(input.allowed_idps)
							? (input.allowed_idps as string[])
							: [],
						auto_redirect_to_identity: input.auto_redirect_to_identity === true,
						policies: [],
					};
					apps.set(app.id, app);
					return send(200, app);
				}
				const pol =
					/^\/access\/apps\/([a-f0-9-]+)\/policies\/([a-f0-9-]+)$/.exec(sub);
				if (pol && (method === "PUT" || method === "DELETE")) {
					const owner = apps.get(pol[1] as string);
					const policy = owner?.policies.find((p) => p.id === pol[2]);
					if (!owner || !policy)
						return send(404, null, false, "policy not found");
					if (method === "DELETE") {
						owner.policies = owner.policies.filter((p) => p !== policy);
						return send(200, { id: policy.id });
					}
					const input = json();
					policy.name = String(input.name ?? policy.name);
					policy.decision = String(input.decision ?? policy.decision);
					if (Array.isArray(input.include)) policy.include = input.include;
					return send(200, policy);
				}
				const a = /^\/access\/apps\/([a-f0-9-]+)(?:\/(policies))?$/.exec(sub);
				const app = a ? apps.get(a[1] as string) : undefined;
				if (!a || !app) return send(404, null, false, "application not found");
				if (!a[2] && method === "GET") return send(200, app);
				if (!a[2] && method === "PUT") {
					const input = json();
					app.name = String(input.name ?? app.name);
					app.domain = String(input.domain ?? app.domain);
					app.session_duration = String(
						input.session_duration ?? app.session_duration,
					);
					if (Array.isArray(input.allowed_idps))
						app.allowed_idps = input.allowed_idps as string[];
					if (typeof input.auto_redirect_to_identity === "boolean")
						app.auto_redirect_to_identity = input.auto_redirect_to_identity;
					return send(200, app);
				}
				if (!a[2] && method === "DELETE") {
					apps.delete(app.id);
					return send(200, { id: app.id });
				}
				if (a[2] && method === "GET") return send(200, app.policies);
				if (a[2] && method === "POST") {
					const input = json();
					const policy: FakePolicy = {
						id: [hex(4), hex(2), hex(2), hex(2), hex(6)].join("-"),
						name: String(input.name ?? "policy"),
						decision: String(input.decision ?? "allow"),
						include: Array.isArray(input.include) ? input.include : [],
					};
					app.policies.push(policy);
					return send(200, policy);
				}
			}
			return send(404, null, false, "not found");
		});
	});
	const host = opts.host ?? "127.0.0.1";
	await new Promise<void>((resolve) =>
		server.listen(opts.port ?? 0, host, resolve),
	);
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	return {
		api: `http://${host}:${port}/client/v4`,
		certs: `http://${host}:${port}/__fake/access/certs`,
		server,
		accountId,
		team,
		tokens,
		zones,
		records,
		tunnels,
		apps,
		idps,
		failDelete,
		failCreate,
		failNext,
		failAfter,
		get ignorePage() {
			return ignorePage;
		},
		set ignorePage(value) {
			ignorePage = value;
		},
		created,
		requests,
		rotateKey(keepOld = false) {
			const next = newKey();
			keys = keepOld ? [next, ...keys] : [next];
			return next.kid;
		},
		setCertsDown(down) {
			certsDown = down;
		},
		issueJwt,
		setConnections(tunnelId, count) {
			const tunnel = tunnels.get(tunnelId);
			if (tunnel) tunnel.connections = count;
		},
		provoke(scenario) {
			const listFor = (name: string): FakeRecord[] => {
				const zoneId = [...zones].find(([zone]) =>
					name.endsWith(`.${zone}`),
				)?.[1];
				if (!zoneId) throw new Error(`no zone holds ${name}`);
				const list = records.get(zoneId) ?? [];
				records.set(zoneId, list);
				return list;
			};
			const recordOf = (name: string) =>
				listFor(name).find((r) => r.name === name);
			const neoApp = (name: string) =>
				[...apps.values()].find(
					(a) => a.domain === name && a.name.startsWith("neo:"),
				);
			const tunnel = [...tunnels.values()].find((t) => !t.deleted);
			const newApp = (name: string, domain: string): FakeAccessApp => {
				const app: FakeAccessApp = {
					id: [hex(4), hex(2), hex(2), hex(2), hex(6)].join("-"),
					aud: hex(32),
					name,
					domain,
					type: "self_hosted",
					session_duration: "24h",
					allowed_idps: [],
					auto_redirect_to_identity: false,
					policies: [],
				};
				apps.set(app.id, app);
				return app;
			};
			const need = <T>(value: T | undefined, what: string): T => {
				if (value === undefined) throw new Error(`provoke: no ${what}`);
				return value;
			};
			switch (scenario.kind) {
				case "dns-missing": {
					const list = listFor(scenario.name);
					for (let n = list.length - 1; n >= 0; n--)
						if (list[n]?.name === scenario.name) list.splice(n, 1);
					return;
				}
				case "dns-wrong-target":
					need(recordOf(scenario.name), "record").content =
						"elsewhere.cfargotunnel.com";
					return;
				case "dns-not-proxied":
					need(recordOf(scenario.name), "record").proxied = false;
					return;
				case "dns-foreign": {
					const list = listFor(scenario.name);
					for (let n = list.length - 1; n >= 0; n--)
						if (list[n]?.name === scenario.name) list.splice(n, 1);
					list.push({
						id: hex(16),
						type: scenario.type ?? "A",
						name: scenario.name,
						content: scenario.content ?? "192.0.2.1",
					});
					return;
				}
				case "dns-duplicate":
					listFor(scenario.name).push({
						id: hex(16),
						type: "A",
						name: scenario.name,
						content: "192.0.2.1",
					});
					return;
				case "dns-orphan":
					listFor(scenario.name).push({
						id: hex(16),
						type: "CNAME",
						name: scenario.name,
						content: `${need(tunnel, "tunnel").id}.cfargotunnel.com`,
						proxied: true,
						comment: `neo:stack:${hex(6)}`,
					});
					return;
				case "access-app-missing":
					apps.delete(need(neoApp(scenario.name), "application").id);
					return;
				case "access-foreign-app":
					newApp(scenario.appName ?? "Somebody's application", scenario.name);
					return;
				case "access-domain-differs":
					need(neoApp(scenario.name), "application").domain =
						`elsewhere-${scenario.name}`;
					return;
				case "access-policy-drift": {
					const app = need(neoApp(scenario.name), "application");
					app.session_duration = app.session_duration === "30d" ? "30m" : "30d";
					app.allowed_idps = [];
					return;
				}
				case "access-policy-too-open": {
					const app = need(neoApp(scenario.name), "application");
					const how = scenario.how ?? "everyone";
					if (how === "extra-policy") {
						app.policies.push({
							id: [hex(4), hex(2), hex(2), hex(2), hex(6)].join("-"),
							name: "open to all",
							decision: "allow",
							include: [{ everyone: {} }],
						});
						return;
					}
					const mine = need(
						app.policies.find((p) => p.name === "neo allow"),
						"policy",
					);
					mine.include.push(
						how === "everyone"
							? { everyone: {} }
							: how === "service-token"
								? { any_valid_service_token: {} }
								: { email: { email: "stranger@evil.example" } },
					);
					return;
				}
				case "access-orphan-app":
					newApp(`neo:${scenario.name}`, scenario.name);
					return;
				case "access-foreign-scope": {
					const host = scenario.name;
					const parent = host.slice(host.indexOf(".") + 1);
					const app = newApp(
						scenario.appName ?? "Somebody's wide application",
						"",
					);
					const other = `other-${hex(3)}.${parent}`;
					if (scenario.shape === "path") app.domain = `${host}/api`;
					else if (scenario.shape === "wildcard") app.domain = `*.${parent}`;
					else if (scenario.shape === "destinations") {
						app.domain = other;
						app.destinations = [{ type: "public", uri: `${host}/admin` }];
					} else {
						app.domain = other;
						app.self_hosted_domains = [`https://${host}/x`];
					}
					const how = scenario.policy ?? "bypass";
					app.policies.push({
						id: [hex(4), hex(2), hex(2), hex(2), hex(6)].join("-"),
						name: "their policy",
						decision: how === "bypass" ? "bypass" : "allow",
						include:
							how === "emails"
								? [{ email: { email: "someone@elsewhere.example" } }]
								: [{ everyone: {} }],
					});
					return;
				}
				case "ingress-missing": {
					const t = need(tunnel, "tunnel");
					t.ingress = t.ingress.filter((e) => e.hostname !== scenario.name);
					return;
				}
				case "ingress-unexpected":
					need(tunnel, "tunnel").ingress.unshift({
						hostname: scenario.name,
						service: "http://127.0.0.1:1",
					});
					return;
				case "tunnel-degraded": {
					const t = need(tunnel, "tunnel");
					t.connections = 1;
					t.degraded = true;
					return;
				}
				case "tunnel-down":
					need(tunnel, "tunnel").connections = 0;
					return;
				case "idp-gone": {
					const at = idps.findIndex((p) => p.name === scenario.name);
					if (at < 0)
						throw new Error(`provoke: no login method ${scenario.name}`);
					idps.splice(at, 1);
					return;
				}
			}
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

function publicTunnel(t: FakeTunnel) {
	return {
		id: t.id,
		name: t.name,
		account_tag: t.account_tag,
		config_src: t.config_src,
		created_at: t.created_at,
		status:
			t.connections > 0 ? (t.degraded ? "degraded" : "healthy") : "inactive",
	};
}

// Command line: only when this file is the program that was started.
if (process.argv[1]?.endsWith("fake-cloudflare.ts")) {
	const arg = (name: string, fallback: string) => {
		const i = process.argv.indexOf(`--${name}`);
		return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
	};
	const token = arg("token", "");
	if (!token) throw new Error("--token is required");
	const fake = await startFakeCloudflare({
		port: Number(arg("port", "8788")),
		host: arg("host", "127.0.0.1"),
		zones: arg("zone", "example.test").split(","),
		team: arg("team", "neo-test"),
		idps: arg("idps", "otp") === "full" ? "full" : "otp",
		tokens: { [token]: {} },
	});
	console.log(`fake cloudflare at ${fake.api}`);
	console.log(`access certs at ${fake.certs}`);
}
