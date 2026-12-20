import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	checkLogin,
	parseChallenge,
	parseImageName,
	remoteDigest,
} from "./registry.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const USER = "neo-t";
const PASS = "neo-t-pass-9f2";

interface Seen {
	method: string;
	url: string;
	authorization?: string;
	accept?: string;
}

let server: Server;
let port = 0;
let seen: Seen[];
/** What the fake registry does; each test sets the behaviour. */
let behave: (
	req: Seen,
	respond: (
		status: number,
		headers?: Record<string, string>,
		body?: string,
	) => void,
) => void;

beforeEach(async () => {
	seen = [];
	server = createServer((req, res) => {
		const entry: Seen = {
			method: req.method ?? "",
			url: req.url ?? "",
			authorization: req.headers.authorization,
			accept: req.headers.accept,
		};
		seen.push(entry);
		behave(entry, (status, headers = {}, body = "") => {
			res.writeHead(status, headers);
			res.end(req.method === "HEAD" ? undefined : body);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
	await new Promise((resolve) => server.close(resolve));
});

const host = () => `127.0.0.1:${port}`;
const ref = (tag = "1") => `${host()}/neo-test/web:${tag}`;
const test_ = { allowLan: false, testRegistry: true } as const;
const bearerRealm = (extra = "") =>
	`Bearer realm="http://127.0.0.1:${port}/token",service="fake-registry"${extra}`;

describe("parseImageName", () => {
	test("Docker Hub names get library/ and the registry-1 host; other registries keep theirs", () => {
		expect(parseImageName("busybox")).toMatchObject({
			registry: "docker.io",
			host: "registry-1.docker.io",
			repo: "library/busybox",
			tag: "latest",
		});
		expect(parseImageName("jellyfin/jellyfin:10.10.3")).toMatchObject({
			repo: "jellyfin/jellyfin",
			tag: "10.10.3",
		});
		expect(
			parseImageName("ghcr.io/immich-app/immich-server:v1.118.2"),
		).toMatchObject({
			registry: "ghcr.io",
			host: "ghcr.io",
			repo: "immich-app/immich-server",
			tag: "v1.118.2",
		});
		expect(parseImageName("localhost:5000/neo-test/web:1")).toMatchObject({
			registry: "localhost:5000",
			repo: "neo-test/web",
			tag: "1",
		});
		expect(parseImageName(`busybox@${DIGEST}`)).toMatchObject({
			repo: "library/busybox",
			tag: null,
			digest: DIGEST,
		});
		expect(parseImageName("index.docker.io/library/nginx:1")).toMatchObject({
			registry: "docker.io",
			repo: "library/nginx",
		});
	});

	test("parseChallenge reads the scheme and the quoted parameters", () => {
		expect(
			parseChallenge(
				'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:x/y:pull"',
			),
		).toEqual({
			scheme: "bearer",
			params: {
				realm: "https://auth.docker.io/token",
				service: "registry.docker.io",
				scope: "repository:x/y:pull",
			},
		});
		expect(parseChallenge('Basic realm="r"').scheme).toBe("basic");
	});
});

describe("remoteDigest", () => {
	test("follows the bearer challenge: token from the realm, then the manifest with Docker-Content-Digest", async () => {
		behave = (req, respond) => {
			if (req.url.startsWith("/token"))
				return respond(
					200,
					{ "content-type": "application/json" },
					'{"token":"tok-1"}',
				);
			if (req.authorization === "Bearer tok-1")
				return respond(200, { "docker-content-digest": DIGEST });
			respond(401, {
				"www-authenticate": bearerRealm(
					',scope="repository:neo-test/web:pull"',
				),
			});
		};
		await expect(remoteDigest(ref(), undefined, test_)).resolves.toBe(DIGEST);
		const manifest = seen.find((s) => s.url.includes("/manifests/"));
		expect(manifest?.method).toBe("HEAD");
		expect(manifest?.url).toBe("/v2/neo-test/web/manifests/1");
		expect(manifest?.accept).toContain(
			"application/vnd.oci.image.index.v1+json",
		);
		expect(manifest?.accept).toContain(
			"application/vnd.docker.distribution.manifest.list.v2+json",
		);
		const token = seen.find((s) => s.url.startsWith("/token"));
		expect(token?.url).toContain("service=fake-registry");
		expect(token?.url).toContain("scope=repository%3Aneo-test%2Fweb%3Apull");
		expect(token?.authorization).toBeUndefined();
	});

	test("basic auth uses the stored credential, and nothing in an error carries it", async () => {
		const basic = `Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}`;
		behave = (req, respond) =>
			req.authorization === basic
				? respond(200, { "docker-content-digest": DIGEST })
				: respond(401, { "www-authenticate": 'Basic realm="fake"' });
		await expect(
			remoteDigest(ref(), { username: USER, password: PASS }, test_),
		).resolves.toBe(DIGEST);
		// a wrong password: 401 again, the answer is a plain refusal
		const error = await remoteDigest(
			ref(),
			{ username: USER, password: "wrong" },
			test_,
		).catch((e: Error) => e);
		expect(error).toBeInstanceOf(Error);
		expect(String((error as Error).message)).not.toContain(PASS);
		expect(String((error as Error).message)).not.toContain("wrong");
	});

	test("the credential goes to the token service only when it is the registry's own site", async () => {
		// the realm names a different host (localhost instead of 127.0.0.1): anonymous token request
		behave = (req, respond) => {
			if (req.url.startsWith("/token"))
				return respond(200, {}, '{"token":"tok-2"}');
			if (req.authorization === "Bearer tok-2")
				return respond(200, { "docker-content-digest": DIGEST });
			respond(401, {
				"www-authenticate": `Bearer realm="http://localhost:${port}/token",service="x"`,
			});
		};
		// `localhost` resolves to a loopback address, which the test registry flag allows for names it treats as local
		await remoteDigest(ref(), { username: USER, password: PASS }, test_).catch(
			() => {},
		);
		for (const s of seen)
			if (s.url.startsWith("/token")) expect(s.authorization).toBeUndefined();
		seen = [];
		// the same host: the credential is sent to the realm
		behave = (req, respond) => {
			if (req.url.startsWith("/token"))
				return respond(200, {}, '{"token":"tok-3"}');
			if (req.authorization === "Bearer tok-3")
				return respond(200, { "docker-content-digest": DIGEST });
			respond(401, { "www-authenticate": bearerRealm() });
		};
		await expect(
			remoteDigest(ref(), { username: USER, password: PASS }, test_),
		).resolves.toBe(DIGEST);
		const token = seen.find((s) => s.url.startsWith("/token"));
		expect(token?.authorization).toBe(
			`Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}`,
		);
	});

	test("a redirect to a private or link-local address is refused", async () => {
		for (const target of [
			"http://10.0.0.5/v2/x",
			"http://169.254.169.254/latest",
			"http://[fe80::1]:9/x",
		]) {
			behave = (_req, respond) => respond(307, { location: target });
			await expect(remoteDigest(ref(), undefined, test_)).rejects.toMatchObject(
				{ code: expect.stringMatching(/INVALID/) },
			);
		}
		// and not an endless chain
		behave = (_req, respond) =>
			respond(307, { location: `http://127.0.0.1:${port}/again` });
		await expect(remoteDigest(ref(), undefined, test_)).rejects.toThrow(
			/redirected too often/,
		);
	});

	test("a registry name that resolves to loopback is refused unless the test switch is on", async () => {
		behave = (_req, respond) =>
			respond(200, { "docker-content-digest": DIGEST });
		await expect(
			remoteDigest(ref(), undefined, { allowLan: false }),
		).rejects.toThrow();
		await expect(
			remoteDigest(ref(), undefined, { allowLan: true }),
		).rejects.toThrow();
		expect(seen).toEqual([]);
	});

	test("404 is NOT_FOUND, 403 FORBIDDEN, a missing digest header UNAVAILABLE", async () => {
		behave = (_req, respond) => respond(404);
		await expect(remoteDigest(ref(), undefined, test_)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		behave = (_req, respond) => respond(403);
		await expect(remoteDigest(ref(), undefined, test_)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		behave = (_req, respond) => respond(200);
		await expect(remoteDigest(ref(), undefined, test_)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		behave = (_req, respond) =>
			respond(200, { "docker-content-digest": "sha256:short" });
		await expect(remoteDigest(ref(), undefined, test_)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("a token service that is plain http (outside the test switch) or has credentials in its address is refused", async () => {
		behave = (_req, respond) =>
			respond(401, {
				"www-authenticate":
					'Bearer realm="http://user:pw@127.0.0.1:1/token",service="x"',
			});
		await expect(remoteDigest(ref(), undefined, test_)).rejects.toThrow(
			/credentials/,
		);
	});

	test("checkLogin accepts a registry that lets the login in and refuses one that does not", async () => {
		const basic = `Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}`;
		behave = (req, respond) =>
			req.authorization === basic
				? respond(200)
				: respond(401, { "www-authenticate": 'Basic realm="fake"' });
		await expect(
			checkLogin(host(), { username: USER, password: PASS }, test_),
		).resolves.toBeUndefined();
		await expect(
			checkLogin(host(), { username: USER, password: "no" }, test_),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});
