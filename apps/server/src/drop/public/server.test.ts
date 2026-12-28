import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { RateLimiter } from "../../auth/ratelimit.js";
import {
	GRANT_HEADER,
	IP_HEADER,
	PROBE_HEADER,
	SHA_HEADER,
} from "../internal-protocol.js";
import { NEUTRAL_PAGE, neutralPage } from "./pages.js";
import { GRANT_COOKIE } from "./server.js";
import { type FakeLink, type PublicRig, startPublic } from "./test-support.js";

let rig: PublicRig;
beforeEach(async () => {
	rig = await startPublic();
});
afterEach(() => rig.close());

const TOKEN = "AAAAAAAAAAAAAAAAAAAAAA";
const OTHER = "BBBBBBBBBBBBBBBBBBBBBB";
const PASSWORD = "correct horse battery";

const fileLink = (over: Partial<FakeLink> = {}): FakeLink => ({
	id: "L1",
	token: TOKEN,
	kind: "download",
	title: "photo.jpg",
	item: {
		id: "I1",
		name: "photo.jpg",
		kind: "file",
		data: Buffer.from("file bytes"),
	},
	...over,
});
const uploadLink = (over: Partial<FakeLink> = {}): FakeLink => ({
	id: "U1",
	token: OTHER,
	kind: "upload",
	title: "Trip photos",
	remaining: 1_000_000,
	...over,
});

/** The cookie a page set, as the browser would send it back. */
function cookieOf(res: { headers: Record<string, unknown> }): string {
	const set = String(res.headers["set-cookie"]);
	return set.slice(0, set.indexOf(";"));
}

const headersOk = (headers: Record<string, unknown>) => {
	expect(headers["referrer-policy"]).toBe("no-referrer");
	expect(headers["x-content-type-options"]).toBe("nosniff");
	expect(headers["cache-control"]).toBe("no-store");
	expect(String(headers["content-security-policy"])).toContain(
		"default-src 'none'",
	);
};

describe("a download link", () => {
	test("shows the file, sets the grant cookie for this link only, and downloads it", async () => {
		rig.fake.links.push(fileLink());
		const page = await rig.get(`/l/${TOKEN}`);
		expect(page.statusCode).toBe(200);
		expect(page.body).toContain("photo.jpg");
		expect(page.body).toContain(`/l/${TOKEN}/item/I1/content`);
		// the cookie: HttpOnly, Secure, Strict, scoped to the link, 12 hours
		const set = String(page.headers["set-cookie"]);
		expect(set).toMatch(new RegExp(`^${GRANT_COOKIE}=gL1\\.signature0123;`));
		expect(set).toContain(`Path=/l/${TOKEN};`);
		expect(set).toContain("Max-Age=43200");
		expect(set).toContain("HttpOnly");
		expect(set).toContain("Secure");
		expect(set).toContain("SameSite=Strict");
		// the grant is not in the page
		expect(page.body).not.toContain("signature0123");

		const file = await rig.get(`/l/${TOKEN}/item/I1/content`, {
			headers: { cookie: cookieOf(page) },
		});
		expect(file.statusCode).toBe(200);
		expect(file.body).toBe("file bytes");
		expect(file.headers["content-disposition"]).toMatch(/^attachment/);
		expect(file.headers["x-content-type-options"]).toBe("nosniff");
		expect(file.headers["content-security-policy"]).toBe("default-src 'none'");
		expect(file.headers["referrer-policy"]).toBe("no-referrer");
	});

	test("passes the preview through, one range at a time, and a file's download never in ranges", async () => {
		rig.fake.links.push(fileLink());
		const cookie = cookieOf(await rig.get(`/l/${TOKEN}`));
		const view = (range?: string) =>
			rig.get(`/l/${TOKEN}/item/I1/view`, {
				headers: { cookie, ...(range ? { range } : {}) },
			});
		const whole = await view();
		expect(whole.statusCode).toBe(200);
		expect(whole.body).toBe("file bytes");
		expect(whole.headers["content-type"]).toBe("image/jpeg");
		expect(whole.headers["content-security-policy"]).toBe(
			"default-src 'none'; sandbox",
		);
		expect(whole.headers["x-content-type-options"]).toBe("nosniff");
		const part = await view("bytes=5-6");
		expect(part.statusCode).toBe(206);
		expect(part.body).toBe("by");
		expect(part.headers["content-range"]).toBe("bytes 5-6/10");
		expect((await view("bytes=50-60")).statusCode).toBe(416);
		// anything but one plain range is not passed on
		await view("bytes=0-1,3-4");
		expect(
			rig.fake.calls
				.filter((c) => c.url === "/item/I1/view")
				.map((c) => c.headers.range),
		).toEqual([undefined, "bytes=5-6", "bytes=50-60", undefined]);

		await rig.get(`/l/${TOKEN}/item/I1/content`, {
			headers: { cookie, range: "bytes=5-6" },
		});
		expect(
			rig.fake.calls.find((c) => c.url === "/item/I1/content")?.headers.range,
		).toBeUndefined();
	});

	test("says so when too many downloads run, with the way back to the link", async () => {
		rig.fake.links.push(fileLink());
		const cookie = cookieOf(await rig.get(`/l/${TOKEN}`));
		rig.fake.full = true;
		const res = await rig.get(`/l/${TOKEN}/item/I1/content`, {
			headers: { cookie },
		});
		expect(res.statusCode).toBe(429);
		expect(res.body).toContain("Try again in a moment");
		expect(res.body).toContain(`href="/l/${TOKEN}"`);
		headersOk(res.headers);
	});

	test("shows no preview without the grant, or of another link's file", async () => {
		rig.fake.links.push(fileLink());
		const cookie = cookieOf(await rig.get(`/l/${TOKEN}`));
		for (const [path, headers] of [
			[`/l/${TOKEN}/item/I1/view`, {}],
			[`/l/${TOKEN}/item/I2/view`, { cookie }],
		] as const) {
			const res = await rig.get(path, { headers });
			expect(res.statusCode).toBe(404);
			expect(res.body).not.toContain("file bytes");
		}
	});

	test("asks neod with the guest's address and the grant, nothing else of the guest", async () => {
		rig.fake.links.push(fileLink());
		const page = await rig.get(`/l/${TOKEN}`, {
			headers: { "user-agent": "Secret Agent", "accept-language": "xx" },
		});
		await rig.get(`/l/${TOKEN}/item/I1/content`, {
			headers: { cookie: cookieOf(page), "user-agent": "Secret Agent" },
		});
		const resolve = rig.fake.calls.find((c) => c.url === "/resolve");
		expect(resolve?.headers[IP_HEADER]).toBe("203.0.113.7");
		expect(resolve?.headers[GRANT_HEADER]).toBeUndefined();
		const content = rig.fake.calls.find((c) => c.url === "/item/I1/content");
		expect(content?.headers[GRANT_HEADER]).toBe("gL1.signature0123");
		expect(content?.headers[IP_HEADER]).toBe("203.0.113.7");
		expect(content?.headers.cookie).toBeUndefined();
		expect(content?.headers["user-agent"]).not.toBe("Secret Agent");
	});

	test("a HEAD request for the file tells neod that nothing is being taken", async () => {
		rig.fake.links.push(fileLink());
		const page = await rig.get(`/l/${TOKEN}`);
		const headers = { cookie: cookieOf(page) };
		await rig.get(`/l/${TOKEN}/item/I1/content`, { method: "HEAD", headers });
		await rig.get(`/l/${TOKEN}/item/I1/content`, { headers });
		expect(
			rig.fake.calls
				.filter((c) => c.url === "/item/I1/content")
				.map((c) => c.headers[PROBE_HEADER]),
		).toEqual(["1", undefined]);
	});

	test("one address has a limit of lookups that find something; then every lookup of its is put off", async () => {
		const small = await startPublic({ served: new RateLimiter(3, 60_000) });
		try {
			small.fake.links.push(fileLink());
			for (let i = 0; i < 3; i++) {
				expect((await small.get(`/l/${TOKEN}`)).statusCode).toBe(200);
			}
			const over = await small.get(`/l/${TOKEN}`);
			expect(over.statusCode).toBe(429);
			// the same answer whether the address leads anywhere or not
			expect((await small.get(`/l/${OTHER}`)).statusCode).toBe(429);
			expect((await small.get(`/l/${OTHER}`)).body).toBe(over.body);
			// another address is not put off
			const other = await small.get(`/l/${TOKEN}`, {
				headers: { "x-forwarded-for": "203.0.113.8" },
			});
			expect(other.statusCode).toBe(200);
		} finally {
			await small.close();
		}
	});

	test("a folder lists its files and downloads as a zip", async () => {
		rig.fake.links.push(
			fileLink({
				item: {
					id: "I2",
					name: "docs",
					kind: "folder",
					data: Buffer.from("PKzip"),
					files: [
						{ path: "a.txt", size: 2 },
						{ path: "sub/<b>.txt", size: 3000 },
					],
				},
			}),
		);
		const page = await rig.get(`/l/${TOKEN}`);
		expect(page.body).toContain("Download all</a>");
		expect(page.body).toContain("a.txt");
		// names are escaped
		expect(page.body).toContain("sub/&lt;b&gt;.txt");
		expect(page.body).not.toContain("<b>.txt");
		expect(page.body).toContain("3.0 kB");
		const zip = await rig.get(`/l/${TOKEN}/item/I2/zip`, {
			headers: { cookie: cookieOf(page) },
		});
		expect(zip.statusCode).toBe(200);
		expect(zip.headers["content-type"]).toBe("application/zip");
		expect(zip.body).toBe("PKzip");
	});

	test("a download without the cookie is the neutral page", async () => {
		rig.fake.links.push(fileLink());
		const res = await rig.get(`/l/${TOKEN}/item/I1/content`);
		expect(res.statusCode).toBe(404);
		expect(res.body).toBe(NEUTRAL_PAGE);
	});
});

describe("the language", () => {
	const german = { "accept-language": "de-DE,de;q=0.9,en;q=0.8" };

	test("goes by the browser: a link's page, the password page and the room's", async () => {
		rig.fake.links.push(fileLink());
		const page = await rig.get(`/l/${TOKEN}`, { headers: german });
		expect(page.body).toContain('<html lang="de">');
		expect(page.body).toContain("Herunterladen</a>");
		rig.fake.links[0] = fileLink({ password: PASSWORD });
		const asks = await rig.get(`/l/${TOKEN}`, { headers: german });
		expect(asks.body).toContain("Passwort nötig");
		const unknown = await rig.get(`/l/${TOKEN}`, {
			headers: { "accept-language": "xx" },
		});
		expect(unknown.body).toContain("Password needed");
	});

	test("one neutral page per language, the same bytes whatever went wrong", async () => {
		const bodies = [];
		for (const path of [
			"/l/nosuchtoken123",
			"/r/nosuchtoken123",
			"/l/short",
			"/anything",
			`/l/${TOKEN}/item/I1/content`,
			`/l/${"x".repeat(400)}`,
		]) {
			const res = await rig.get(path, { headers: german });
			expect(res.statusCode, path).toBe(404);
			bodies.push(res.body);
		}
		expect(new Set(bodies)).toEqual(new Set([neutralPage("de")]));
		expect(bodies[0]).not.toBe(NEUTRAL_PAGE);
	});
});

describe("a password", () => {
	beforeEach(() => {
		rig.fake.links.push(fileLink({ password: PASSWORD }));
	});

	test("the link asks first and sets no cookie", async () => {
		const res = await rig.get(`/l/${TOKEN}`);
		expect(res.statusCode).toBe(200);
		expect(res.body).toContain('type="password"');
		expect(res.body).toContain(`action="/l/${TOKEN}/password"`);
		expect(res.body).not.toContain("photo.jpg");
		expect(res.headers["set-cookie"]).toBeUndefined();
	});

	test("a wrong password asks again, the right one opens the link and sets the cookie", async () => {
		const wrong = await rig.get(`/l/${TOKEN}/password`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			payload: "password=nope",
		});
		expect(wrong.statusCode).toBe(200);
		expect(wrong.body).toContain("That password is not right.");
		expect(wrong.headers["set-cookie"]).toBeUndefined();

		const right = await rig.get(`/l/${TOKEN}/password`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			payload: `password=${encodeURIComponent(PASSWORD)}`,
		});
		expect(right.statusCode).toBe(200);
		expect(right.body).toContain("photo.jpg");
		const file = await rig.get(`/l/${TOKEN}/item/I1/content`, {
			headers: { cookie: cookieOf(right) },
		});
		expect(file.body).toBe("file bytes");
		headersOk(right.headers);
	});

	test("an empty or oversized password is the neutral page and never reaches neod", async () => {
		for (const payload of ["password=", "x=1", `password=${"p".repeat(600)}`]) {
			const res = await rig.get(`/l/${TOKEN}/password`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				payload,
			});
			expect(res.body).toBe(NEUTRAL_PAGE);
		}
		expect(rig.fake.calls.filter((c) => c.url === "/resolve")).toHaveLength(0);
	});
});

describe("an upload-only link", () => {
	test("shows the drop zone with the script from this host, and its base path", async () => {
		rig.fake.links.push(uploadLink());
		const page = await rig.get(`/l/${OTHER}`);
		expect(page.statusCode).toBe(200);
		expect(page.body).toContain("Trip photos");
		expect(page.body).toContain(`data-base="/l/${OTHER}"`);
		expect(page.body).toContain(
			'<script src="/assets/drop-public.js"></script>',
		);
		// no inline script or style: the policy forbids both
		expect(page.body).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
		expect(page.body).not.toMatch(/\sstyle=/);
		expect(page.body).not.toMatch(/\son[a-z]+=/);
	});

	test("the page says which chunk size to cut files into only when the service was given one", async () => {
		rig.fake.links.push(uploadLink());
		const plain = await rig.get(`/l/${OTHER}`);
		expect(plain.body).not.toContain("data-chunk");
		const small = await startPublic({ chunkBytes: 65536 });
		try {
			small.fake.links.push(uploadLink());
			const page = await small.get(`/l/${OTHER}`);
			expect(page.body).toContain('data-chunk="65536"');
		} finally {
			await small.close();
		}
	});

	test("the whole flow goes through to neod: begin, two chunks, commit", async () => {
		rig.fake.links.push(uploadLink());
		const page = await rig.get(`/l/${OTHER}`);
		const cookie = cookieOf(page);
		const base = `/l/${OTHER}/upload`;
		const begun = await rig.get(`${base}/begin`, {
			method: "POST",
			headers: { cookie, "content-type": "application/json" },
			payload: JSON.stringify({ name: "a.bin", size: 6, kind: "file" }),
		});
		expect(begun.statusCode).toBe(200);
		const { id } = begun.json() as { id: string };
		for (const [offset, part] of [
			[0, "abc"],
			[3, "def"],
		] as const) {
			const res = await rig.get(`${base}/${id}/chunk?offset=${offset}`, {
				method: "PUT",
				headers: {
					cookie,
					"content-type": "application/octet-stream",
					[SHA_HEADER]: createHash("sha256").update(part).digest("hex"),
				},
				payload: part,
			});
			expect(res.statusCode).toBe(200);
			expect(res.json()).toEqual({ received: offset + 3 });
		}
		const status = await rig.get(`${base}/${id}/status`, {
			headers: { cookie },
		});
		expect(status.json()).toEqual({ state: "open", received: 6 });
		const done = await rig.get(`${base}/${id}/commit`, {
			method: "POST",
			headers: { cookie },
		});
		expect(done.json()).toEqual({ state: "done" });
		expect(rig.fake.committed).toEqual([
			{ linkId: "U1", name: "a.bin", data: Buffer.from("abcdef") },
		]);
		headersOk(done.headers);
	});

	test("neod's refusals reach the page as they are: quota 413, offset 409 with where to go on, checksum 422", async () => {
		rig.fake.links.push(uploadLink({ remaining: 5 }));
		const cookie = cookieOf(await rig.get(`/l/${OTHER}`));
		const base = `/l/${OTHER}/upload`;
		const big = await rig.get(`${base}/begin`, {
			method: "POST",
			headers: { cookie, "content-type": "application/json" },
			payload: JSON.stringify({ name: "a.bin", size: 50, kind: "file" }),
		});
		expect(big.statusCode).toBe(413);
		expect(big.json()).toMatchObject({ reason: "quota" });
		const { id } = (
			await rig.get(`${base}/begin`, {
				method: "POST",
				headers: { cookie, "content-type": "application/json" },
				payload: JSON.stringify({ name: "a.bin", size: 4, kind: "file" }),
			})
		).json() as { id: string };
		const chunk = (offset: number, sha: string) =>
			rig.get(`${base}/${id}/chunk?offset=${offset}`, {
				method: "PUT",
				headers: {
					cookie,
					"content-type": "application/octet-stream",
					[SHA_HEADER]: sha,
				},
				payload: "ab",
			});
		const wrongOffset = await chunk(2, "0".repeat(64));
		expect(wrongOffset.statusCode).toBe(409);
		expect(wrongOffset.json()).toMatchObject({ received: 0 });
		const wrongSha = await chunk(0, "0".repeat(64));
		expect(wrongSha.statusCode).toBe(422);
	});

	test("abort is passed on", async () => {
		rig.fake.links.push(uploadLink());
		const cookie = cookieOf(await rig.get(`/l/${OTHER}`));
		const base = `/l/${OTHER}/upload`;
		const { id } = (
			await rig.get(`${base}/begin`, {
				method: "POST",
				headers: { cookie, "content-type": "application/json" },
				payload: JSON.stringify({ name: "a.bin", size: 4, kind: "file" }),
			})
		).json() as { id: string };
		const res = await rig.get(`${base}/${id}/abort`, {
			method: "POST",
			headers: { cookie },
		});
		expect(res.json()).toEqual({ ok: true });
	});
});

describe("every response", () => {
	test("carries the security headers, pages, assets and the neutral page alike", async () => {
		rig.fake.links.push(fileLink(), uploadLink());
		const cookie = cookieOf(await rig.get(`/l/${TOKEN}`));
		const csp =
			"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
		for (const res of await Promise.all([
			rig.get(`/l/${TOKEN}`),
			rig.get(`/l/${OTHER}`),
			rig.get("/assets/drop-public.js"),
			rig.get("/assets/drop-public.css"),
			rig.get("/l/CCCCCCCCCCCCCCCCCCCCCC"),
			rig.get("/nothing"),
			rig.get("/"),
			rig.get(`/l/${TOKEN}/item/I1/content`, { headers: { cookie } }),
		])) {
			expect(res.headers["content-security-policy"]).toBe(
				res.statusCode === 200 && res.headers["content-disposition"]
					? "default-src 'none'"
					: csp,
			);
			expect(res.headers["referrer-policy"]).toBe("no-referrer");
			expect(res.headers["x-content-type-options"]).toBe("nosniff");
			expect(res.headers["cache-control"]).toBe("no-store");
		}
	});

	// Review-5, m-5: the framework answers a bad URL before the onRequest hook runs.
	test("a URL the router cannot take gets the same neutral page with the same headers", async () => {
		for (const path of ["/%", "/l/%E0%A4%A", `/l/${TOKEN}/%zz`]) {
			const res = await rig.get(path);
			expect(res.statusCode, path).toBe(404);
			expect(res.body, path).toBe(NEUTRAL_PAGE);
			expect(res.headers["content-security-policy"], path).toContain(
				"default-src 'none'",
			);
			expect(res.headers["referrer-policy"], path).toBe("no-referrer");
			expect(res.headers["x-content-type-options"], path).toBe("nosniff");
			expect(res.headers["cache-control"], path).toBe("no-store");
		}
	});

	test("the assets are served with their types", async () => {
		const js = await rig.get("/assets/drop-public.js");
		expect(js.statusCode).toBe(200);
		expect(js.headers["content-type"]).toMatch(/^text\/javascript/);
		expect(js.body).toContain("/upload/begin");
		const css = await rig.get("/assets/drop-public.css");
		expect(css.headers["content-type"]).toMatch(/^text\/css/);
		const other = await rig.get("/assets/other.js");
		expect(other.body).toBe(NEUTRAL_PAGE);
	});
});

describe("the host", () => {
	test("a wrong host, no host and a missing hostname get the neutral page", async () => {
		rig.fake.links.push(fileLink());
		for (const headers of [
			{ host: "evil.example.test" },
			{ host: "drop.example.test.evil.test" },
			{ host: "" },
		]) {
			const res = await rig.app.inject({
				method: "GET",
				url: `/l/${TOKEN}`,
				headers: { "x-forwarded-for": "203.0.113.7", ...headers },
			});
			expect(res.statusCode).toBe(404);
			expect(res.body).toBe(NEUTRAL_PAGE);
		}
		// the hostname is not published (or neo has not said): nothing is served
		rig.fake.hostname = null;
		await rig.app.close();
		const off = await startPublic({ hostname: () => null });
		try {
			off.fake.links.push(fileLink());
			const res = await off.get(`/l/${TOKEN}`);
			expect(res.statusCode).toBe(404);
			expect(res.body).toBe(NEUTRAL_PAGE);
		} finally {
			await off.close();
		}
	});

	test("the right host with a port and in capitals is accepted", async () => {
		rig.fake.links.push(fileLink());
		const res = await rig.get(`/l/${TOKEN}`, {
			headers: { host: "Drop.Example.Test:443" },
		});
		expect(res.statusCode).toBe(200);
	});
});

describe("neo", () => {
	test("not answering is the neutral page, not an error page", async () => {
		rig.fake.links.push(fileLink());
		rig.fake.down = true;
		const res = await rig.get(`/l/${TOKEN}`);
		expect(res.statusCode).toBe(404);
		expect(res.body).toBe(NEUTRAL_PAGE);
	});

	test("the config call reads the hostname", async () => {
		expect(await rig.api.config()).toEqual({ hostname: "drop.example.test" });
		rig.fake.hostname = null;
		expect(await rig.api.config()).toEqual({ hostname: null });
	});
});

describe("isolation", () => {
	test("the sources of neo-drop-public import neither the database, the storage, the file system nor the Drop services", () => {
		const dir = fileURLToPath(new URL(".", import.meta.url));
		const forbidden =
			/from\s+["'](?:node:)?(?:fs|fs\/promises|child_process|worker_threads)["']|from\s+["'][^"']*(?:\/db\/|\/storage\.js|\/uploads\.js|\/links\.js|\/items\.js|\/files\/|better-sqlite3|drizzle-orm|@neo\/host)/;
		const sources = readdirSync(dir).filter(
			(name) =>
				name.endsWith(".ts") &&
				!name.endsWith(".test.ts") &&
				name !== "test-support.ts",
		);
		expect(sources).toContain("server.ts");
		expect(sources).toContain("main.ts");
		for (const name of sources) {
			expect(forbidden.test(readFileSync(join(dir, name), "utf8")), name).toBe(
				false,
			);
		}
	});
});

describe("the page script", () => {
	test("is valid JavaScript with no dependency on anything but the page", async () => {
		const { Script } = await import("node:vm");
		const { ASSETS, SCRIPT_PATH } = await import("./assets.js");
		const text = (ASSETS[SCRIPT_PATH]?.body ?? Buffer.alloc(0)).toString(
			"utf8",
		);
		expect(() => new Script(text)).not.toThrow();
		expect(text).not.toMatch(/\bimport\b|\brequire\b|eval\(|innerHTML/);
	});

	test("an upload that fails for good is aborted, so its room goes back at once", async () => {
		const { ASSETS, SCRIPT_PATH } = await import("./assets.js");
		const text = (ASSETS[SCRIPT_PATH]?.body ?? Buffer.alloc(0)).toString(
			"utf8",
		);
		expect(text).toContain('"/upload/" + id + "/abort"');
	});
});

describe("a password link whose file is still uploading", () => {
	const post = () =>
		rig.get(`/l/${TOKEN}/password`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			payload: `password=${encodeURIComponent(PASSWORD)}`,
		});

	test("can be looked at again without the password, by the guest who gave it", async () => {
		const link = fileLink({ password: PASSWORD, pending: true });
		rig.fake.links.push(link);
		const waiting = await post();
		expect(waiting.body).toContain("This file is still being uploaded.");
		expect(waiting.body).toContain(`href="/l/${TOKEN}/again"`);
		const cookie = cookieOf(waiting);

		link.pending = false;
		const there = await rig.get(`/l/${TOKEN}/again`, { headers: { cookie } });
		expect(there.body).toContain("photo.jpg");
		expect(there.body).not.toContain('type="password"');
		headersOk(there.headers);
		const file = await rig.get(`/l/${TOKEN}/item/I1/content`, {
			headers: { cookie },
		});
		expect(file.body).toBe("file bytes");

		// without the grant, or with one that is not this link's, it asks
		const held: Record<string, string>[] = [
			{},
			{ cookie: `${GRANT_COOKIE}=gL9.signature0123` },
		];
		for (const headers of held) {
			const asked = await rig.get(`/l/${TOKEN}/again`, { headers });
			expect(asked.body).toContain('type="password"');
			expect(asked.body).not.toContain("photo.jpg");
		}
		// the link's own page still asks each time
		const plain = await rig.get(`/l/${TOKEN}`, { headers: { cookie } });
		expect(plain.body).toContain('type="password"');
	});

	test("is the neutral page once the link is gone", async () => {
		const link = fileLink({ password: PASSWORD, pending: true });
		rig.fake.links.push(link);
		const cookie = cookieOf(await post());
		link.revoked = true;
		const res = await rig.get(`/l/${TOKEN}/again`, { headers: { cookie } });
		expect(res.body).toBe(NEUTRAL_PAGE);
	});
});
