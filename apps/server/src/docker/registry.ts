import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { NeoError } from "@neo/shared";
import { isSafeAddress, type SafeLookup, safeLookup } from "../iso/ssrf.js";

// The Docker Registry HTTP API v2, as far as neo needs it: the digest a tag points to now (the update check) and a
// credential test. The server fetches addresses the owner typed, so every connection goes through the address filter
// of the ISO download (`safeLookup`), every redirect is judged again, and credentials are sent to the registry's own
// host (and the token service it names, when that is the same site) and nowhere else.

export const DOCKER_HUB = "registry-1.docker.io";
const MANIFEST_ACCEPT = [
	"application/vnd.oci.image.index.v1+json",
	"application/vnd.docker.distribution.manifest.list.v2+json",
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.docker.distribution.manifest.v2+json",
].join(", ");
const TIMEOUT_MS = 15_000;
const MAX_BODY = 256 * 1024;
const MAX_REDIRECTS = 3;

export interface ImageName {
	/** The registry as the owner knows it: `docker.io`, `ghcr.io`, `localhost:5000`. */
	registry: string;
	/** The host to connect to (`registry-1.docker.io` for Docker Hub). */
	host: string;
	/** `library/busybox`, `immich-app/immich-server`. */
	repo: string;
	tag: string | null;
	digest: string | null;
}

/** Splits `[registry/]path[:tag][@digest]` the way Docker does; a first part without `.`/`:` and not `localhost` is a path. */
export function parseImageName(ref: string): ImageName {
	let rest = ref;
	let digest: string | null = null;
	const at = rest.indexOf("@");
	if (at !== -1) {
		digest = rest.slice(at + 1);
		rest = rest.slice(0, at);
	}
	let tag: string | null = null;
	const slash = rest.lastIndexOf("/");
	const colon = rest.lastIndexOf(":");
	if (colon > slash) {
		tag = rest.slice(colon + 1);
		rest = rest.slice(0, colon);
	}
	const parts = rest.split("/");
	let registry = "docker.io";
	const first = parts[0] ?? "";
	if (
		parts.length > 1 &&
		(first.includes(".") || first.includes(":") || first === "localhost")
	) {
		registry = first;
		parts.shift();
	}
	if (registry === "index.docker.io" || registry === "registry-1.docker.io")
		registry = "docker.io";
	let repo = parts.join("/");
	if (registry === "docker.io" && !repo.includes("/")) repo = `library/${repo}`;
	return {
		registry,
		host: registry === "docker.io" ? DOCKER_HUB : registry,
		repo,
		tag: tag ?? (digest ? null : "latest"),
		digest,
	};
}

export interface RegistryAuthInput {
	username: string;
	password: string;
}

export interface RegistryOptions {
	/** A registry on the private network (the registry's own switch). */
	allowLan: boolean;
	/**
	 * `NEO_TEST_REGISTRY=1`: a registry on this host over plain http (the fixture registry of the real tests). Never set
	 * in production.
	 */
	testRegistry?: boolean;
	/** Replaces the address filter (a seam for tests). */
	isSafe?: (ip: string) => boolean;
	timeoutMs?: number;
}

interface Answer {
	status: number;
	headers: Record<string, string | string[] | undefined>;
	body: string;
}

const isLocalName = (host: string): boolean => {
	const bare = host.replace(/:\d+$/, "");
	return bare === "localhost" || bare === "127.0.0.1" || bare === "::1";
};

/** One request, no redirects followed; the connection goes through the address filter. */
function once(
	url: URL,
	method: "GET" | "HEAD",
	headers: Record<string, string>,
	lookup: SafeLookup,
	isSafe: (ip: string) => boolean,
	timeoutMs: number,
): Promise<Answer> {
	return new Promise((resolve, reject) => {
		const literal = url.hostname.replace(/^\[|\]$/g, "");
		// An address literal never reaches `lookup`: judge it here.
		if (isIP(literal) !== 0 && !isSafe(literal)) {
			reject(new NeoError("INVALID", "The registry address is not allowed"));
			return;
		}
		const send = url.protocol === "https:" ? httpsRequest : httpRequest;
		const req = send(
			url,
			{ method, headers, lookup: lookup as never, timeout: timeoutMs },
			(res) => {
				const chunks: Buffer[] = [];
				let size = 0;
				res.on("data", (c: Buffer) => {
					size += c.length;
					if (size > MAX_BODY) {
						req.destroy(new Error("The registry answer is too large"));
						return;
					}
					chunks.push(c);
				});
				res.on("end", () =>
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks).toString("utf8"),
					}),
				);
				res.on("error", reject);
			},
		);
		req.on("timeout", () =>
			req.destroy(new Error("The registry did not answer")),
		);
		req.on("error", reject);
		req.end();
	});
}

const first = (v: string | string[] | undefined): string | undefined =>
	Array.isArray(v) ? v[0] : v;

/** `Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="..."` as a map. */
export function parseChallenge(header: string): {
	scheme: string;
	params: Record<string, string>;
} {
	const scheme = (header.split(/\s+/, 1)[0] ?? "").toLowerCase();
	const params: Record<string, string> = {};
	for (const m of header.matchAll(/([a-zA-Z_]+)="([^"]*)"/g))
		params[(m[1] as string).toLowerCase()] = m[2] as string;
	return { scheme, params };
}

/** Whether a token service may receive the registry's credentials: the same site, or Docker Hub's own. */
function realmMayHaveCredentials(registryHost: string, realm: URL): boolean {
	const host = realm.hostname;
	const reg = registryHost.replace(/:\d+$/, "");
	if (host === reg) return true;
	if (reg === DOCKER_HUB && host === "auth.docker.io") return true;
	return false;
}

const basic = (a: RegistryAuthInput): string =>
	`Basic ${Buffer.from(`${a.username}:${a.password}`).toString("base64")}`;

/**
 * One authenticated request to a registry: tries without credentials, follows the `WWW-Authenticate` challenge
 * (a bearer token from the realm, or basic auth with the stored credential), and follows at most three redirects, each
 * judged again.
 */
export async function registryRequest(
	registry: ImageName,
	path: string,
	method: "GET" | "HEAD",
	auth: RegistryAuthInput | undefined,
	opts: RegistryOptions,
	accept?: string,
): Promise<Answer> {
	const local = opts.testRegistry === true && isLocalName(registry.host);
	const isSafe =
		opts.isSafe ??
		((ip: string) =>
			isSafeAddress(ip, opts.allowLan) ||
			(local && (ip === "127.0.0.1" || ip === "::1")));
	const lookup = safeLookup(opts.allowLan, { isSafe });
	const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
	const scheme = local ? "http" : "https";
	const start = new URL(`${scheme}://${registry.host}${path}`);
	const baseHeaders: Record<string, string> = {
		"user-agent": "neod",
		...(accept ? { accept } : {}),
	};

	const follow = async (
		url: URL,
		headers: Record<string, string>,
	): Promise<Answer> => {
		let current = url;
		for (let hop = 0; ; hop++) {
			const res = await once(
				current,
				method,
				headers,
				lookup,
				isSafe,
				timeoutMs,
			);
			if (res.status >= 300 && res.status < 400) {
				const location = first(res.headers.location);
				if (!location || hop >= MAX_REDIRECTS)
					throw new NeoError(
						"UNAVAILABLE",
						"The registry redirected too often",
					);
				const next = new URL(location, current);
				if (next.protocol !== "https:" && !(local && next.protocol === "http:"))
					throw new NeoError(
						"INVALID",
						"The registry redirected to a plain http address",
					);
				// credentials never follow a redirect to another host
				const { authorization: _drop, ...rest } = headers;
				current = next;
				headers = next.host === url.host ? headers : rest;
				continue;
			}
			return res;
		}
	};

	let res = await follow(start, baseHeaders);
	if (res.status !== 401) return res;
	const challenge = parseChallenge(
		first(res.headers["www-authenticate"]) ?? "",
	);
	if (challenge.scheme === "basic" && auth)
		return follow(start, { ...baseHeaders, authorization: basic(auth) });
	if (challenge.scheme !== "bearer" || !challenge.params.realm) return res;
	let realm: URL;
	try {
		realm = new URL(challenge.params.realm);
	} catch {
		throw new NeoError(
			"UNAVAILABLE",
			"The registry sent an invalid token service",
		);
	}
	if (realm.protocol !== "https:" && !(local && realm.protocol === "http:"))
		throw new NeoError("INVALID", "The token service is not https");
	if (realm.username || realm.password)
		throw new NeoError("INVALID", "The token service address has credentials");
	if (challenge.params.service)
		realm.searchParams.set("service", challenge.params.service);
	if (challenge.params.scope)
		realm.searchParams.set("scope", challenge.params.scope);
	const tokenHeaders: Record<string, string> = { "user-agent": "neod" };
	if (auth && realmMayHaveCredentials(registry.host, realm))
		tokenHeaders.authorization = basic(auth);
	const tokenAnswer = await once(
		realm,
		"GET",
		tokenHeaders,
		lookup,
		isSafe,
		timeoutMs,
	);
	if (tokenAnswer.status !== 200)
		throw new NeoError(
			"FORBIDDEN",
			tokenAnswer.status === 401
				? "The registry did not accept the credentials"
				: `The token service answered ${tokenAnswer.status}`,
		);
	let token = "";
	try {
		const body = JSON.parse(tokenAnswer.body) as {
			token?: string;
			access_token?: string;
		};
		token = body.token ?? body.access_token ?? "";
	} catch {
		// handled below
	}
	if (!token)
		throw new NeoError("UNAVAILABLE", "The token service sent no token");
	res = await follow(start, {
		...baseHeaders,
		authorization: `Bearer ${token}`,
	});
	return res;
}

/** The digest a tag (or digest reference) points to in the registry now: `HEAD /v2/<name>/manifests/<tag>`. */
export async function remoteDigest(
	ref: string,
	auth: RegistryAuthInput | undefined,
	opts: RegistryOptions,
): Promise<string> {
	const name = parseImageName(ref);
	const reference = name.digest ?? name.tag ?? "latest";
	const res = await registryRequest(
		name,
		`/v2/${name.repo}/manifests/${reference}`,
		"HEAD",
		auth,
		opts,
		MANIFEST_ACCEPT,
	);
	if (res.status === 404)
		throw new NeoError("NOT_FOUND", "The registry does not have this image");
	if (res.status === 401 || res.status === 403)
		throw new NeoError(
			"FORBIDDEN",
			"The registry needs a login for this image",
		);
	if (res.status !== 200)
		throw new NeoError("UNAVAILABLE", `The registry answered ${res.status}`);
	const digest = first(res.headers["docker-content-digest"]);
	if (!digest || !/^sha256:[a-f0-9]{64}$/.test(digest))
		throw new NeoError("UNAVAILABLE", "The registry sent no digest");
	return digest;
}

/** `GET /v2/` with the credential: true when the registry lets this login in. */
export async function checkLogin(
	host: string,
	auth: RegistryAuthInput,
	opts: RegistryOptions,
): Promise<void> {
	const name = parseImageName(`${host}/x/x`);
	const res = await registryRequest(name, "/v2/", "GET", auth, opts);
	if (res.status === 200) return;
	if (res.status === 401 || res.status === 403)
		throw new NeoError(
			"FORBIDDEN",
			"The registry did not accept the credentials",
		);
	throw new NeoError("UNAVAILABLE", `The registry answered ${res.status}`);
}
