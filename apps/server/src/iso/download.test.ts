import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import {
	createServer as createHttp,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import { createServer as createHttps } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import { ChecksumError, checkRedirect, fetchToFile } from "./download.js";
import { isSafeAddress, safeLookup } from "./ssrf.js";

const fixture = (name: string) =>
	readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url));

// Servers listen on 127.0.0.1. The filter refuses loopback, so these tests allow exactly 127.0.0.1 through the
// `isSafe` seam and keep every other rule of the real filter.
const testSafe = (ip: string) =>
	ip === "127.0.0.1" || isSafeAddress(ip, false, []);

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
let handler: Handler = () => {};
let http: Server;
let https: Server;
let base = "";
let tlsBase = "";
const servers: Server[] = [];
let dir = "";

beforeAll(async () => {
	http = createHttp((req, res) => handler(req, res));
	https = createHttps(
		{ key: fixture("test-only-key.pem"), cert: fixture("test-only-cert.pem") },
		(req, res) => handler(req, res),
	);
	for (const s of [http, https]) {
		await new Promise<void>((done) => s.listen(0, "127.0.0.1", done));
		servers.push(s);
	}
	base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
	tlsBase = `https://127.0.0.1:${(https.address() as AddressInfo).port}`;
	dir = mkdtempSync(join(tmpdir(), "neo-download-"));
});
afterAll(async () => {
	for (const s of servers) {
		s.closeAllConnections();
		await new Promise((done) => s.close(done));
	}
	rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
	handler = () => {};
});

let n = 0;
const target = () => join(dir, `file-${++n}.part`);
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const baseOpts = () => ({
	allowLan: false,
	maxBytes: 1_000_000,
	signal: new AbortController().signal,
	onProgress: () => {},
	isSafe: testSafe,
	// self-signed test certificate
	tlsCa: fixture("test-only-cert.pem"),
});

describe("fetchToFile", () => {
	test("downloads, counts the bytes, hashes them while streaming and reports progress", async () => {
		const body = Buffer.alloc(300_000, 7);
		handler = (_req, res) => {
			res.writeHead(200, { "content-length": String(body.length) });
			res.end(body);
		};
		const file = target();
		const seen: Array<[number, number | null]> = [];
		const result = await fetchToFile(new URL(`${base}/a.iso`), file, {
			...baseOpts(),
			onProgress: (sent, total) => seen.push([sent, total]),
		});
		expect(result).toEqual({
			bytes: body.length,
			sha256: sha(body),
			lastModified: null,
		});
		expect(readFileSync(file).equals(body)).toBe(true);
		expect(seen.at(-1)).toEqual([body.length, body.length]);
	});

	test("a given checksum that matches passes", async () => {
		const body = Buffer.from("hello neod");
		handler = (_req, res) => res.end(body);
		const file = target();
		await expect(
			fetchToFile(new URL(`${base}/x`), file, {
				...baseOpts(),
				expected: { algo: "sha256", hex: sha(body).toUpperCase() },
			}),
		).resolves.toMatchObject({ bytes: body.length });
	});

	test("a SHA-512 is compared too, and the SHA-256 is still told, with the time the server gives", async () => {
		const body = Buffer.from("hello neod");
		handler = (_req, res) => {
			res.setHeader("last-modified", "Tue, 29 Dec 2026 01:02:03 GMT");
			res.end(body);
		};
		const hex = createHash("sha512").update(body).digest("hex");
		await expect(
			fetchToFile(new URL(`${base}/x`), target(), {
				...baseOpts(),
				expected: { algo: "sha512", hex },
			}),
		).resolves.toEqual({
			bytes: body.length,
			sha256: sha(body),
			lastModified: Date.UTC(2026, 11, 29, 1, 2, 3),
		});
		const file = target();
		await expect(
			fetchToFile(new URL(`${base}/x`), file, {
				...baseOpts(),
				expected: { algo: "sha512", hex: "0".repeat(128) },
			}),
		).rejects.toBeInstanceOf(ChecksumError);
		expect(existsSync(file)).toBe(false);
	});

	test("with the hosts named, a redirect to any other one is not followed", async () => {
		const asked: string[] = [];
		handler = (req, res) => {
			asked.push(String(req.url));
			res.writeHead(302, {
				location: `${base.replace("127.0.0.1", "localhost")}/other`,
			});
			res.end();
		};
		await expect(
			fetchToFile(new URL(`${base}/x`), target(), {
				...baseOpts(),
				hosts: ["127.0.0.1"],
			}),
		).rejects.toThrow(
			"The server redirects to localhost, which is not allowed",
		);
		expect(asked).toEqual(["/x"]);
	});

	test("checksum mismatch fails with both values and leaves no staging file", async () => {
		const body = Buffer.from("hello neod");
		handler = (_req, res) => res.end(body);
		const file = target();
		await expect(
			fetchToFile(new URL(`${base}/x`), file, {
				...baseOpts(),
				expected: { algo: "sha256", hex: "0".repeat(64) },
			}),
		).rejects.toThrow(
			`Checksum mismatch: expected ${"0".repeat(64)}, got ${sha(body)}`,
		);
		expect(existsSync(file)).toBe(false);
	});

	test("a redirect is followed and the final body arrives", async () => {
		handler = (req, res) => {
			if (req.url === "/start") {
				res.writeHead(302, { location: "/next" });
				return res.end();
			}
			res.end("done");
		};
		const file = target();
		const result = await fetchToFile(
			new URL(`${base}/start`),
			file,
			baseOpts(),
		);
		expect(result.bytes).toBe(4);
	});

	test("a redirect to a private address is refused", async () => {
		handler = (_req, res) => {
			res.writeHead(302, { location: "http://10.1.2.3:8080/secret" });
			res.end();
		};
		const file = target();
		await expect(
			fetchToFile(new URL(`${base}/x`), file, baseOpts()),
		).rejects.toThrow(/not allowed/);
		expect(existsSync(file)).toBe(false);
	});

	test("allowLan is for the address the owner typed: a redirect to another host in the LAN is still refused", async () => {
		handler = (_req, res) => {
			res.writeHead(302, { location: "http://192.168.1.5:8080/secret" });
			res.end();
		};
		const file = target();
		await expect(
			fetchToFile(new URL(`${base}/x`), file, {
				...baseOpts(),
				allowLan: true,
				connectTimeoutMs: 500,
				// the real rules for everything but the test server's own address
				isSafe: (ip, lan) => ip === "127.0.0.1" || isSafeAddress(ip, lan, []),
			}),
		).rejects.toThrow(/not allowed/);
		expect(existsSync(file)).toBe(false);
	});

	test("with allowLan, a redirect inside the same host is followed, and a LAN address typed by the owner is allowed", async () => {
		let hits = 0;
		handler = (req, res) => {
			hits++;
			if (req.url === "/x") {
				res.writeHead(302, { location: "/y" });
				return res.end();
			}
			res.writeHead(200, { "content-length": "2" });
			res.end("ok");
		};
		const result = await fetchToFile(new URL(`${base}/x`), target(), {
			...baseOpts(),
			allowLan: true,
			isSafe: (ip, lan) => ip === "127.0.0.1" || isSafeAddress(ip, lan, []),
		});
		expect(result.bytes).toBe(2);
		expect(hits).toBe(2);
	});

	test("a redirect body is not read: the response is destroyed", async () => {
		let closed = false;
		handler = (req, res) => {
			if (req.url === "/x") {
				res.writeHead(302, { location: "/y" });
				res.write("x".repeat(1000));
				res.on("close", () => {
					closed = true;
				});
				return;
			}
			res.writeHead(200, { "content-length": "2" });
			res.end("ok");
		};
		await fetchToFile(new URL(`${base}/x`), target(), baseOpts());
		await new Promise((done) => setTimeout(done, 50));
		expect(closed).toBe(true);
	});

	test("a redirect to the metadata address and to loopback by another name is refused", async () => {
		for (const location of [
			"http://169.254.169.254/latest/meta-data/",
			"http://[::1]:8080/",
			"http://[::ffff:169.254.169.254]/",
			"http://2130706433:1/", // 127.0.0.1 in decimal, read by the URL parser
			"http://0x7f.1:1/", // the same in hex parts
		]) {
			handler = (_req, res) => {
				res.writeHead(302, { location });
				res.end();
			};
			await expect(
				fetchToFile(new URL(`${base}/x`), target(), {
					...baseOpts(),
					// the real rules, with nothing extra allowed
					isSafe: (ip) => isSafeAddress(ip, false, []),
				}),
			).rejects.toThrow(/not allowed/);
		}
	});

	test("more than 5 redirects fail", async () => {
		let hops = 0;
		handler = (_req, res) => {
			hops += 1;
			res.writeHead(302, { location: `/hop${hops}` });
			res.end();
		};
		await expect(
			fetchToFile(new URL(`${base}/x`), target(), baseOpts()),
		).rejects.toThrow(/Too many redirects/);
		expect(hops).toBe(6);
	});

	test("exactly 5 redirects are followed", async () => {
		let hops = 0;
		handler = (_req, res) => {
			if (hops < 5) {
				hops += 1;
				res.writeHead(302, { location: `/hop${hops}` });
				return res.end();
			}
			res.end("end");
		};
		await expect(
			fetchToFile(new URL(`${base}/x`), target(), baseOpts()),
		).resolves.toMatchObject({ bytes: 3 });
	});

	test("https to http downgrade is refused", async () => {
		handler = (_req, res) => {
			res.writeHead(302, { location: `${base}/plain` });
			res.end();
		};
		const file = target();
		await expect(
			fetchToFile(new URL(`${tlsBase}/x`), file, baseOpts()),
		).rejects.toThrow(/https to http/);
		expect(existsSync(file)).toBe(false);
	});

	test("checkRedirect: protocols, user names and downgrades", () => {
		const here = new URL("https://example.com/a");
		expect(() =>
			checkRedirect(here, new URL("https://other.example/b")),
		).not.toThrow();
		expect(() =>
			checkRedirect(
				new URL("http://a.example/"),
				new URL("https://b.example/"),
			),
		).not.toThrow();
		expect(() => checkRedirect(here, new URL("http://example.com/a"))).toThrow(
			/https to http/,
		);
		expect(() => checkRedirect(here, new URL("ftp://example.com/a"))).toThrow(
			/http and https/,
		);
		expect(() => checkRedirect(here, new URL("file:///etc/passwd"))).toThrow(
			/http and https/,
		);
		expect(() =>
			checkRedirect(here, new URL("https://u:p@example.com/a")),
		).toThrow(/user name/);
	});

	test("a user name or password in the address is refused before anything is sent", async () => {
		let hit = false;
		handler = (_req, res) => {
			hit = true;
			res.end();
		};
		await expect(
			fetchToFile(
				new URL(
					`http://user:pw@127.0.0.1:${(http.address() as AddressInfo).port}/`,
				),
				target(),
				baseOpts(),
			),
		).rejects.toThrow(/user name/);
		await expect(
			fetchToFile(new URL("ftp://example.com/x.iso"), target(), baseOpts()),
		).rejects.toThrow(/http and https/);
		expect(hit).toBe(false);
	});

	test("an oversize Content-Length aborts before anything is written", async () => {
		handler = (_req, res) => {
			res.writeHead(200, { "content-length": "5000" });
			res.write("x");
			setTimeout(() => res.end(), 50);
		};
		const file = target();
		await expect(
			fetchToFile(new URL(`${base}/x`), file, {
				...baseOpts(),
				maxBytes: 1000,
			}),
		).rejects.toThrow("The download is larger than the free space allows");
		expect(existsSync(file)).toBe(false);
	});

	test("a stream longer than maxBytes aborts, and the partial file is removed", async () => {
		handler = (_req, res) => {
			// no Content-Length: the running count must catch it
			res.write(Buffer.alloc(600, 1));
			setTimeout(() => {
				res.write(Buffer.alloc(600, 1));
				setTimeout(() => res.end(), 100);
			}, 20);
		};
		const file = target();
		await expect(
			fetchToFile(new URL(`${base}/x`), file, {
				...baseOpts(),
				maxBytes: 1000,
			}),
		).rejects.toThrow("The download is larger than the free space allows");
		expect(existsSync(file)).toBe(false);
	});

	test("a status other than 200 fails", async () => {
		handler = (_req, res) => {
			res.writeHead(404);
			res.end("no");
		};
		const file = target();
		await expect(
			fetchToFile(new URL(`${base}/x`), file, baseOpts()),
		).rejects.toThrow("The server answered 404");
		expect(existsSync(file)).toBe(false);
	});

	test("an empty body fails", async () => {
		handler = (_req, res) => res.end();
		await expect(
			fetchToFile(new URL(`${base}/x`), target(), baseOpts()),
		).rejects.toThrow(/empty/);
	});

	test("a stalled server hits the idle timeout", async () => {
		handler = (_req, res) => {
			res.write("x");
			// never ends
		};
		const file = target();
		await expect(
			fetchToFile(new URL(`${base}/x`), file, {
				...baseOpts(),
				idleTimeoutMs: 150,
			}),
		).rejects.toThrow(/stopped sending/);
		expect(existsSync(file)).toBe(false);
	});

	test("once the headers are in, only the body timer watches a stall: the owner reads the stall, not a reset", async () => {
		handler = (_req, res) => {
			res.write("x");
			// never ends
		};
		// The request's own timer (a socket timer) and the body timer have the same duration and would fire at about the same
		// moment, which one is handled first depends on load. The body timer is held back here, so that the request's timer
		// would certainly fire first: if it still watched, it would destroy the socket and the response would end with a reset.
		const real = globalThis.setTimeout;
		const spy = vi
			.spyOn(globalThis, "setTimeout")
			.mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) =>
				real(fn, ms === 137 ? 137 + 400 : ms, ...rest)) as typeof setTimeout);
		const file = target();
		try {
			await expect(
				fetchToFile(new URL(`${base}/x`), file, {
					...baseOpts(),
					idleTimeoutMs: 137,
				}),
			).rejects.toThrow(/The server stopped sending data/);
		} finally {
			spy.mockRestore();
		}
		expect(existsSync(file)).toBe(false);
	});

	test("a server that never sends headers is stopped by the request's timer", async () => {
		handler = () => {
			// no answer at all
		};
		await expect(
			fetchToFile(new URL(`${base}/x`), target(), {
				...baseOpts(),
				idleTimeoutMs: 150,
			}),
		).rejects.toThrow(/The server stopped sending data/);
	});

	test("a server that never sends headers after a redirect is stopped as well", async () => {
		handler = (req, res) => {
			if (req.url === "/start") {
				res.writeHead(302, { location: "/next" });
				return res.end();
			}
			// no answer at all
		};
		await expect(
			fetchToFile(new URL(`${base}/start`), target(), {
				...baseOpts(),
				idleTimeoutMs: 150,
			}),
		).rejects.toThrow(/The server stopped sending data/);
	});

	test("the abort signal ends the download and removes the file", async () => {
		handler = (_req, res) => {
			res.write("x");
		};
		const controller = new AbortController();
		const file = target();
		const pending = fetchToFile(new URL(`${base}/x`), file, {
			...baseOpts(),
			signal: controller.signal,
		});
		setTimeout(() => controller.abort(), 100);
		await expect(pending).rejects.toThrow();
		expect(existsSync(file)).toBe(false);
	});

	test("a lookup answering a private address is refused at connect time", async () => {
		let hit = false;
		handler = (_req, res) => {
			hit = true;
			res.end("never");
		};
		const port = (http.address() as AddressInfo).port;
		let first = true;
		// The name answers a public address once (when it is vetted) and the private one when the socket connects.
		const lookup = safeLookup(false, {
			resolve: (_h, _o, cb) => {
				cb(null, [
					{ address: first ? "93.184.216.34" : "127.0.0.2", family: 4 },
				]);
				first = false;
			},
			own: [],
		});
		// vetting call, as a client would do before connecting
		await new Promise<void>((done) =>
			lookup("rebind.example", {}, () => done()),
		);
		const file = target();
		await expect(
			fetchToFile(new URL(`http://rebind.example:${port}/x`), file, {
				...baseOpts(),
				lookup,
			}),
		).rejects.toThrow(/not allowed/);
		expect(hit).toBe(false);
		expect(existsSync(file)).toBe(false);
	});

	test("the default lookup refuses a name that resolves to loopback", async () => {
		const port = (http.address() as AddressInfo).port;
		const file = target();
		await expect(
			fetchToFile(new URL(`http://localhost:${port}/x`), file, {
				allowLan: false,
				maxBytes: 1000,
				signal: new AbortController().signal,
				onProgress: () => {},
			}),
		).rejects.toThrow(/not allowed/);
		// and a literal loopback address is refused without a lookup at all
		await expect(
			fetchToFile(new URL(`http://127.0.0.1:${port}/x`), file, {
				allowLan: true,
				maxBytes: 1000,
				signal: new AbortController().signal,
				onProgress: () => {},
			}),
		).rejects.toThrow(/not allowed/);
	});
});
