import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import {
	createServer as createTlsServer,
	type request as httpsRequest,
} from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { APP_REQUEST_TIMEOUT_MS, appRequest, ownCheck } from "./app-request.js";

const HOST = "immich.lab.example.net";
const servers: Server[] = [];
afterEach(() => {
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		server.close();
	}
});

/** A gateway played by a plain server: the request is the same but for the TLS in front of it. */
async function gateway(
	handle: Parameters<typeof createServer>[1],
): Promise<number> {
	const server = createServer(handle);
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return (server.address() as AddressInfo).port;
}

const ask = (port: number, over: Record<string, unknown> = {}) =>
	appRequest(
		"127.0.0.1",
		HOST,
		{ method: "GET", path: "/api/things?page=2", headers: {} },
		{ limit: 100, port, send: httpRequest, ...over },
	);

describe("a request to an app through the gateway", () => {
	test("asks the gateway's own address under the app's name, and follows nothing", async () => {
		const seen: Array<Record<string, unknown>> = [];
		const port = await gateway((request, response) => {
			let body = "";
			request.on("data", (part) => {
				body += part;
			});
			request.on("end", () => {
				seen.push({
					method: request.method,
					url: request.url,
					host: request.headers.host,
					cookie: request.headers.cookie,
					length: request.headers["content-length"],
					body,
				});
				response.writeHead(302, {
					location: "https://elsewhere.example.com/x",
					"content-type": "text/html",
					"set-cookie": ["a=1", "b=2"],
				});
				response.end("moved");
			});
		});
		const reply = await appRequest(
			"127.0.0.1",
			HOST,
			{
				method: "POST",
				path: "/api/things?page=2",
				// a host of the caller's own is not sent
				headers: { cookie: "c=1", host: "other.example.com" },
				body: "ü",
			},
			{ limit: 100, port, send: httpRequest },
		);
		expect(seen).toEqual([
			{
				method: "POST",
				url: "/api/things?page=2",
				host: HOST,
				cookie: "c=1",
				length: "2",
				body: "ü",
			},
		]);
		expect(reply).toEqual({
			status: 302,
			contentType: "text/html",
			location: "https://elsewhere.example.com/x",
			setCookie: ["a=1", "b=2"],
			body: Buffer.from("moved"),
			truncated: false,
		});
	});

	test("goes over TLS to port 443 with the app's name", async () => {
		const options: unknown[] = [];
		const reply = await appRequest(
			"192.168.1.2",
			HOST,
			{ method: "GET", path: "/", headers: {} },
			{
				limit: 1,
				send: ((given: unknown) => {
					options.push(given);
					throw new Error("not sent");
				}) as unknown as typeof httpsRequest,
			},
		);
		expect(reply).toBeNull();
		expect(options[0]).toMatchObject({
			host: "192.168.1.2",
			localAddress: "192.168.1.2",
			port: 443,
			servername: HOST,
			headers: { host: HOST },
		});
	});

	test("stops reading at the limit", async () => {
		const port = await gateway((_request, response) => {
			response.writeHead(200, { "content-type": "text/plain" });
			response.write("x".repeat(60));
			response.write("y".repeat(60));
			// never ends: what is read is enough
		});
		const reply = await ask(port);
		expect(reply?.truncated).toBe(true);
		expect(reply?.body).toHaveLength(100);
	});

	test("answers null after 30 seconds, or what was set", async () => {
		expect(APP_REQUEST_TIMEOUT_MS).toBe(30_000);
		const port = await gateway(() => {});
		expect(await ask(port, { timeoutMs: 50 })).toBeNull();
	});

	test("a whole answer that only trickles is cut off too", async () => {
		const port = await gateway((_request, response) => {
			response.writeHead(200);
			const timer = setInterval(() => response.write("."), 10);
			response.on("close", () => clearInterval(timer));
		});
		expect(await ask(port, { timeoutMs: 80 })).toBeNull();
	});

	test("answers null when nobody listens", async () => {
		expect(await ask(1)).toBeNull();
	});
});

// A real handshake: the request carries the grant and the app's cookies, so whoever cannot show a certificate for the
// app's name gets none of it. Needs the openssl binary (skipped without it).
const hasOpenssl = (() => {
	try {
		execFileSync("openssl", ["version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

describe.skipIf(!hasOpenssl)("who the request is sent to", () => {
	let dir: string;
	let ca: string;
	let ours: { key: string; cert: string };
	let others: { key: string; cert: string };

	const openssl = (...args: string[]) =>
		execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
	const key = (out: string) => [
		"-newkey",
		"ec",
		"-pkeyopt",
		"ec_paramgen_curve:prime256v1",
		"-nodes",
		"-keyout",
		out,
	];
	/** A certificate of the CA for one name. */
	const leaf = (file: string, name: string) => {
		writeFileSync(join(dir, `${file}.cnf`), `subjectAltName=DNS:${name}\n`);
		openssl(
			"req",
			...key(`${file}.key`),
			"-out",
			`${file}.csr`,
			"-subj",
			`/CN=${name}`,
		);
		openssl(
			"x509",
			"-req",
			"-in",
			`${file}.csr`,
			"-CA",
			"ca.pem",
			"-CAkey",
			"ca.key",
			"-CAcreateserial",
			"-out",
			`${file}.pem`,
			"-days",
			"2",
			"-extfile",
			`${file}.cnf`,
		);
		return {
			key: readFileSync(join(dir, `${file}.key`), "utf8"),
			cert: readFileSync(join(dir, `${file}.pem`), "utf8"),
		};
	};

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "neo-app-request-"));
		openssl(
			"req",
			"-x509",
			...key("ca.key"),
			"-out",
			"ca.pem",
			"-days",
			"2",
			"-subj",
			"/CN=test authority",
		);
		ca = readFileSync(join(dir, "ca.pem"), "utf8");
		ours = leaf("ours", HOST);
		others = leaf("others", "somebody.example.com");
	});
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	/** Listens at `address` with a certificate and writes down what reaches it. */
	async function answering(
		credentials: { key: string; cert: string },
		address = "127.0.0.1",
	) {
		const got: Array<{ cookie: string | undefined; from: string | undefined }> =
			[];
		const server = createTlsServer(credentials, (request, response) => {
			got.push({
				cookie: request.headers.cookie,
				from: request.socket.remoteAddress,
			});
			response.end("answered");
		});
		server.on("tlsClientError", () => undefined);
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, address, resolve));
		return { got, port: (server.address() as AddressInfo).port };
	}
	const send = (port: number, trusted?: string, address = "127.0.0.1") =>
		appRequest(
			address,
			HOST,
			{ method: "GET", path: "/", headers: { cookie: "grant=secret" } },
			{ limit: 100, port, ...(trusted ? { ca: trusted } : {}) },
		);

	test("is this server's gateway with a certificate for the name, asked from that same address", async () => {
		const gateway = await answering(ours, "127.0.0.2");
		expect((await send(gateway.port, ca, "127.0.0.2"))?.status).toBe(200);
		expect(gateway.got).toEqual([
			{ cookie: "grant=secret", from: "127.0.0.2" },
		]);
		expect(await ownCheck("127.0.0.2", HOST, { port: gateway.port, ca })).toBe(
			"ok",
		);
	});

	test.each([
		["a certificate for another name", () => others, true],
		["a certificate of an authority nobody trusts", () => ours, false],
	])(
		"sends nothing to somebody answering with %s",
		async (_name, with_, trusted) => {
			const stranger = await answering(with_());
			expect(await send(stranger.port, trusted ? ca : undefined)).toBeNull();
			expect(stranger.got).toEqual([]);
			expect(
				await ownCheck("127.0.0.1", HOST, {
					port: stranger.port,
					...(trusted ? { ca } : {}),
				}),
			).toBe("certificate");
		},
	);

	test("sends nothing from an address that is not this server's", async () => {
		const gateway = await answering(ours);
		// documentation addresses: no machine of this test holds one
		expect(await send(gateway.port, ca, "203.0.113.7")).toBeNull();
		expect(
			await ownCheck("203.0.113.7", HOST, { port: gateway.port, ca }),
		).toBe("unreachable");
		expect(gateway.got).toEqual([]);
	});
});
