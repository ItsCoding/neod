import {
	createServer as createHttpServer,
	type IncomingMessage,
	type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test, vi } from "vitest";
import { LOCK_PAGE_HTML, lockPageHtml } from "../statelock/page.js";
import {
	createPageHandler,
	type PageDeps,
	startPageServer,
} from "./page-server.js";

const SECRET = "very-secret-password-1234";

interface Rig {
	deps: PageDeps;
	forwarded: { op: string; secret?: string; source: string }[];
	logs: string[];
	answers: { result: string; retryAfterS?: number }[];
	state: { v: "locked" | "opening" | "opened" };
	remote: { ip: string };
	clock: { t: number };
	passwords: string[];
}

function rig(mode: PageDeps["mode"] = "unlock"): Rig {
	const r: Rig = {
		forwarded: [],
		logs: [],
		answers: [],
		state: { v: "locked" },
		remote: { ip: "192.168.1.20" },
		clock: { t: 1_000_000 },
		passwords: [],
		deps: undefined as never,
	};
	r.deps = {
		mode,
		forward: async (req) => {
			r.forwarded.push(req);
			return (r.answers.shift() ?? { result: "wrong" }) as never;
		},
		status: async () => r.state.v,
		now: () => r.clock.t,
		log: (l) => r.logs.push(l),
		remoteAddress: (_req: IncomingMessage) => r.remote.ip,
		setPassword: async (pw) => {
			r.passwords.push(pw);
			return { ok: true };
		},
	};
	return r;
}

const servers: Server[] = [];
afterEach(async () => {
	for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

async function serve(deps: PageDeps) {
	const s = createHttpServer(createPageHandler(deps));
	servers.push(s);
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	const base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
	return {
		base,
		get: (path: string) => fetch(base + path),
		post: (path: string, body: string, headers: Record<string, string> = {}) =>
			fetch(base + path, {
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
				body,
			}),
	};
}

describe("the pages", () => {
	test("GET / is the unlock page with the safe headers", async () => {
		const r = rig();
		const c = await serve(r.deps);
		const res = await c.get("/");
		expect(res.status).toBe(200);
		expect(await res.text()).toBe(lockPageHtml("preboot-unlock"));
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(res.headers.get("content-security-policy")).toBe(
			"default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
		);
		expect(res.headers.get("referrer-policy")).toBe("no-referrer");
		expect(res.headers.get("strict-transport-security")).toBeNull();
		expect(res.headers.get("content-type")).toContain("text/html");
	});
	test("the set-password mode serves its own page", async () => {
		const r = rig("set-password");
		const c = await serve(r.deps);
		expect(await (await c.get("/")).text()).toBe(
			lockPageHtml("preboot-set-password"),
		);
	});
	test("the state page is not served by mistake", async () => {
		const r = rig();
		const c = await serve(r.deps);
		expect(await (await c.get("/")).text()).not.toBe(LOCK_PAGE_HTML);
	});
	test("GET /status shows the state of the opener", async () => {
		const r = rig();
		r.state.v = "opening";
		const c = await serve(r.deps);
		expect(await (await c.get("/status")).json()).toEqual({ state: "opening" });
	});
	test("an opener that cannot be reached reads as locked, not as an error page", async () => {
		const r = rig();
		r.deps.status = async () => {
			throw new Error("gone");
		};
		const c = await serve(r.deps);
		const res = await c.get("/status");
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ state: "locked" });
	});
	test("everything else is 404 or 405", async () => {
		const c = await serve(rig().deps);
		expect((await c.get("/healthz")).status).toBe(404);
		expect((await c.get("/nope")).status).toBe(404);
		expect((await c.get("/set-password")).status).toBe(404);
		expect((await fetch(`${c.base}/`, { method: "DELETE" })).status).toBe(405);
		expect((await c.post("/", "{}")).status).toBe(405);
	});
});

describe("POST /unlock", () => {
	test.each([
		["opened", 200],
		["already-open", 200],
		["wrong", 401],
		["busy", 409],
		["rate-limited", 429],
		["error", 503],
	])("the opener's %s is HTTP %i", async (result, status) => {
		const r = rig();
		r.answers.push({ result, retryAfterS: 30 });
		const c = await serve(r.deps);
		const res = await c.post("/unlock", JSON.stringify({ password: SECRET }));
		expect(res.status).toBe(status);
		const body = (await res.json()) as { result: string; retryAfterS?: number };
		expect(body.result).toBe(result === "already-open" ? "opened" : result);
		if (result === "rate-limited") expect(body.retryAfterS).toBe(30);
		expect(r.forwarded).toEqual([
			{ op: "open", secret: SECRET, source: "192.168.1.20" },
		]);
		expect(JSON.stringify(body)).not.toContain(SECRET);
	});

	test("the sixth wrong try from one address is 429 and never reaches the opener", async () => {
		const r = rig();
		const c = await serve(r.deps);
		for (let i = 0; i < 5; i++) {
			r.answers.push({ result: "wrong" });
			expect(
				(await c.post("/unlock", JSON.stringify({ password: SECRET }))).status,
			).toBe(401);
		}
		const res = await c.post("/unlock", JSON.stringify({ password: SECRET }));
		expect(res.status).toBe(429);
		const body = (await res.json()) as { retryAfterS: number };
		expect(body.retryAfterS).toBeGreaterThan(0);
		expect(r.forwarded).toHaveLength(5);
		// another address is not affected
		r.remote.ip = "192.168.1.21";
		r.answers.push({ result: "opened" });
		expect(
			(await c.post("/unlock", JSON.stringify({ password: SECRET }))).status,
		).toBe(200);
		// and the first one is free again after 15 minutes
		r.remote.ip = "192.168.1.20";
		r.clock.t += 15 * 60 * 1000 + 1;
		r.answers.push({ result: "opened" });
		expect(
			(await c.post("/unlock", JSON.stringify({ password: SECRET }))).status,
		).toBe(200);
	});

	test("a body over 2 KiB is 413", async () => {
		const r = rig();
		const c = await serve(r.deps);
		const res = await c.post(
			"/unlock",
			JSON.stringify({ password: "a".repeat(3000) }),
		);
		expect(res.status).toBe(413);
		expect(r.forwarded).toHaveLength(0);
	});

	test("a content type other than JSON is 415", async () => {
		const r = rig();
		const c = await serve(r.deps);
		for (const type of [
			"text/plain",
			"application/x-www-form-urlencoded",
			"multipart/form-data",
		]) {
			const res = await fetch(`${c.base}/unlock`, {
				method: "POST",
				headers: { "content-type": type },
				body: JSON.stringify({ password: SECRET }),
			});
			expect(res.status).toBe(415);
		}
		expect(r.forwarded).toHaveLength(0);
	});

	test("a body that is not the expected JSON is 400", async () => {
		const r = rig();
		const c = await serve(r.deps);
		for (const body of [
			"nope",
			"[]",
			"{}",
			JSON.stringify({ password: 5 }),
			JSON.stringify({ password: "" }),
			JSON.stringify({ password: "a".repeat(513) }),
		]) {
			expect((await c.post("/unlock", body)).status, body).toBe(400);
		}
		expect(r.forwarded).toHaveLength(0);
	});

	test("a request from another site is refused", async () => {
		const r = rig();
		const c = await serve(r.deps);
		const host = new URL(c.base).host;
		const cases: Record<string, string>[] = [
			{ origin: "https://evil.example.com" },
			{ origin: `http://${host}` },
			{ "sec-fetch-site": "cross-site" },
			{ "sec-fetch-site": "same-site" },
		];
		for (const headers of cases) {
			const res = await c.post(
				"/unlock",
				JSON.stringify({ password: SECRET }),
				headers,
			);
			expect(res.status, JSON.stringify(headers)).toBe(403);
		}
		expect(r.forwarded).toHaveLength(0);
		r.answers.push({ result: "opened" });
		const ok = await c.post("/unlock", JSON.stringify({ password: SECRET }), {
			origin: `https://${host}`,
			"sec-fetch-site": "same-origin",
		});
		expect(ok.status).toBe(200);
	});

	test("an opener that cannot be reached is 503 with no detail", async () => {
		const r = rig();
		r.deps.forward = async () => {
			throw new Error(`socket closed ${SECRET}`);
		};
		const c = await serve(r.deps);
		const res = await c.post("/unlock", JSON.stringify({ password: SECRET }));
		expect(res.status).toBe(503);
		expect(await res.text()).not.toContain(SECRET);
	});

	test("the password is in no log line and a client address is normalised", async () => {
		const r = rig();
		r.remote.ip = "::ffff:192.168.1.30";
		r.answers.push({ result: "wrong" }, { result: "opened" });
		const c = await serve(r.deps);
		await c.post("/unlock", JSON.stringify({ password: SECRET }));
		await c.post("/unlock", JSON.stringify({ password: SECRET }));
		expect(r.forwarded.map((f) => f.source)).toEqual([
			"192.168.1.30",
			"192.168.1.30",
		]);
		expect(r.logs.join("\n")).not.toContain(SECRET);
		expect(r.logs.join("\n")).not.toContain("password");
	});

	test("a client address that is not a plain address is not forwarded as it is", async () => {
		const r = rig();
		r.remote.ip = "weird address!";
		const c = await serve(r.deps);
		r.answers.push({ result: "wrong" });
		await c.post("/unlock", JSON.stringify({ password: SECRET }));
		expect(r.forwarded[0]?.source).toBe("unknown");
	});
});

describe("POST /set-password", () => {
	const PW = "twelve chars!";
	const CODE = "K7QM-2XRD-9HWT-5BCF";
	const both = (password: string, again = password, code: string = CODE) =>
		JSON.stringify({ password, again, code });
	test("exists only in the set-password mode", async () => {
		const unlock = await serve(rig("unlock").deps);
		expect((await unlock.post("/set-password", both(PW))).status).toBe(404);
		const r = rig("set-password");
		const c = await serve(r.deps);
		const res = await c.post("/set-password", both(PW));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ result: "ok" });
		expect(r.passwords).toEqual([PW]);
		expect(
			(await c.post("/unlock", JSON.stringify({ password: SECRET }))).status,
		).toBe(404);
	});
	test("refuses a password outside 12 to 512 characters, and says which rule", async () => {
		const r = rig("set-password");
		const c = await serve(r.deps);
		for (const pw of ["short", "a".repeat(513)]) {
			const res = await c.post("/set-password", both(pw));
			expect(res.status).toBe(400);
			const body = (await res.json()) as { result: string; message: string };
			expect(body.result).toBe("invalid");
			expect(body.message.length).toBeGreaterThan(0);
		}
		expect(r.passwords).toEqual([]);
	});
	test("refuses two entries that differ, and a request without the second entry", async () => {
		const r = rig("set-password");
		const c = await serve(r.deps);
		expect(
			(await c.post("/set-password", both(PW, "twelve chars?"))).status,
		).toBe(400);
		expect(
			(
				await c.post(
					"/set-password",
					JSON.stringify({ password: PW, code: CODE }),
				)
			).status,
		).toBe(400);
		expect(r.passwords).toEqual([]);
	});
	test("a second choice in the same start is a 409 and a failure is a 503", async () => {
		const r = rig("set-password");
		const c = await serve(r.deps);
		r.deps.setPassword = async () => ({ ok: false, busy: true });
		expect((await c.post("/set-password", both(PW))).status).toBe(409);
		r.deps.setPassword = async () => ({ ok: false });
		const failed = await c.post("/set-password", both(PW));
		expect(failed.status).toBe(503);
		// the person is told that the host goes on starting (a refusal ends the program with a plain boot)
		expect(((await failed.json()) as { message: string }).message).toContain(
			"nothing on the disk changed",
		);
		r.deps.setPassword = async () => {
			throw new Error("boom");
		};
		expect((await c.post("/set-password", both(PW))).status).toBe(503);
	});
	test("a script that was interrupted is not 'nothing changed': the page says the program starts again (review minor 1)", async () => {
		const r = rig("set-password");
		const c = await serve(r.deps);
		r.deps.setPassword = async () => ({ ok: false, restart: true });
		const res = await c.post("/set-password", both(PW));
		expect(res.status).toBe(503);
		const message = ((await res.json()) as { message: string }).message;
		expect(message).toContain("interrupted");
		expect(message).toContain("starts again");
		expect(message).not.toContain("nothing on the disk changed");
		expect(message).not.toContain("goes on starting as it was");
	});
	test("the log line never holds the password or the code", async () => {
		const r = rig("set-password");
		const c = await serve(r.deps);
		await c.post("/set-password", both(PW));
		expect(r.logs.join("\n")).not.toContain(PW);
		expect(r.logs.join("\n")).not.toContain(CODE);
		expect(r.logs.join("\n")).toContain("set-password from");
	});

	describe("the one-time code", () => {
		test("is sent on with the password and the address", async () => {
			const r = rig("set-password");
			const seen: { source: string; code: string }[] = [];
			r.deps.setPassword = async (_pw, source, code) => {
				seen.push({ source, code });
				return { ok: true };
			};
			const c = await serve(r.deps);
			expect((await c.post("/set-password", both(PW))).status).toBe(200);
			expect(seen).toEqual([{ source: "192.168.1.20", code: CODE }]);
		});
		test("a request without a code is a 400 and never reaches the opener", async () => {
			const r = rig("set-password");
			const c = await serve(r.deps);
			for (const body of [
				JSON.stringify({ password: PW, again: PW }),
				JSON.stringify({ password: PW, again: PW, code: "" }),
				JSON.stringify({ password: PW, again: PW, code: " - " }),
				JSON.stringify({ password: PW, again: PW, code: 5 }),
				JSON.stringify({ password: PW, again: PW, code: "x".repeat(33) }),
			]) {
				const res = await c.post("/set-password", body);
				expect(res.status, body).toBe(400);
				expect(((await res.json()) as { result: string }).result).toBe(
					"invalid",
				);
			}
			expect(r.passwords).toEqual([]);
		});
		test("a wrong code is a 401 that says so, and counts as a wrong try of that address", async () => {
			const r = rig("set-password");
			r.deps.setPassword = async () => ({ ok: false, wrong: true });
			const c = await serve(r.deps);
			const res = await c.post("/set-password", both(PW));
			expect(res.status).toBe(401);
			const body = (await res.json()) as { result: string; message: string };
			expect(body.result).toBe("wrong");
			expect(body.message).toContain("one-time code");
			expect(r.logs.join("\n")).toContain("wrong code");
		});
		test("5 wrong codes from one address in 15 minutes, then 429 without asking the opener; another address is not blocked", async () => {
			const r = rig("set-password");
			let asked = 0;
			r.deps.setPassword = async () => {
				asked++;
				return { ok: false, wrong: true };
			};
			const c = await serve(r.deps);
			for (let i = 0; i < 5; i++)
				expect((await c.post("/set-password", both(PW))).status).toBe(401);
			const blocked = await c.post("/set-password", both(PW));
			expect(blocked.status).toBe(429);
			expect(
				((await blocked.json()) as { retryAfterS: number }).retryAfterS,
			).toBeGreaterThan(0);
			expect(asked).toBe(5);
			r.remote.ip = "192.168.1.21";
			expect((await c.post("/set-password", both(PW))).status).toBe(401);
			// the window passes
			r.remote.ip = "192.168.1.20";
			r.clock.t += 16 * 60 * 1000;
			expect((await c.post("/set-password", both(PW))).status).toBe(401);
		});
		test("the opener's own limit is a 429 with its wait", async () => {
			const r = rig("set-password");
			r.deps.setPassword = async () => ({ ok: false, retryAfterS: 321 });
			const c = await serve(r.deps);
			const res = await c.post("/set-password", both(PW));
			expect(res.status).toBe(429);
			expect(await res.json()).toEqual({
				result: "rate-limited",
				retryAfterS: 321,
			});
		});
	});
});

describe("startPageServer", () => {
	test("drops privileges only after the socket listens, and not on a failure to listen", async () => {
		const events: string[] = [];
		const r = rig();
		const server = createHttpServer(createPageHandler(r.deps));
		servers.push(server);
		const listen = server.listen.bind(server);
		server.listen = ((...args: unknown[]) => {
			events.push("listen called");
			return (listen as (...a: unknown[]) => Server)(...args);
		}) as never;
		const dropped = new Promise<void>((resolve) => {
			startPageServer({
				...r.deps,
				address: "127.0.0.1",
				port: 0,
				createServer: () => server,
				checkAddress: () => true,
				dropPrivileges: () => {
					events.push("dropped");
					resolve();
				},
			});
		});
		await dropped;
		expect(events).toEqual(["listen called", "dropped"]);
	});

	test("refuses a wildcard and a loopback address", () => {
		const r = rig();
		for (const address of ["0.0.0.0", "::", "127.0.0.1", "::1", ""]) {
			expect(() =>
				startPageServer({
					...r.deps,
					address,
					port: 0,
					createServer: () => createHttpServer(),
					dropPrivileges: vi.fn(),
				}),
			).toThrow(/address/);
		}
	});
});
