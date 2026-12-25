import { createHost } from "@neo/host";
import type { Network } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { setGatewayLocked } from "../gateway/service.js";
import { overPlainHttp } from "./session-transport.js";
import { createAuth } from "./sessions.js";
import { issueSetupToken } from "./setup-token.js";

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const PASSWORD = "correct horse battery";
const AWAY = "192.168.1.20";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup() {
	const db = openDb(":memory:");
	cleanup.push(() => void db.$client.close());
	runMigrations(db);
	const clock = { t: T0 };
	const auth = createAuth(db, { now: () => clock.t });
	await auth.setupWithToken(issueSetupToken(db, clock.t), PASSWORD);
	/** A sign-in of a known device: its session cookie, ready for `validate`. */
	const signIn = async (
		input: {
			ip?: string;
			secure?: boolean;
			plainHttp?: boolean;
			network?: Network;
		} = {},
	) => {
		const result = await auth.login({
			password: PASSWORD,
			ip: input.ip ?? AWAY,
			network: input.network ?? "lan",
			secure: input.secure ?? false,
			...(input.plainHttp !== undefined && { plainHttp: input.plainHttp }),
			cookie: knownDevice(auth),
		});
		const set = result.setCookies.find((c) => /neo_session=/.test(c)) as string;
		return { cookie: set.split(";")[0] as string, set };
	};
	const live = (cookie: string) => auth.validate(cookie, "lan") !== null;
	return { db, auth, clock, signIn, live };
}

describe("a sign-in over http from the network", () => {
	test("ends when the gateway has a certificate", async () => {
		const { db, clock, signIn, live } = await setup();
		const { cookie } = await signIn();
		expect(live(cookie)).toBe(true);
		setGatewayLocked(db, true, clock.t);
		expect(live(cookie)).toBe(false);
	});

	test("lasts twelve hours before that", async () => {
		const { auth, clock, signIn, live } = await setup();
		const { cookie, set } = await signIn();
		expect(auth.validate(cookie, "lan")?.expiresAt).toBe(T0 + 12 * HOUR);
		expect(set).not.toMatch(/Max-Age=(?!43200)\d/);
		clock.t = T0 + 12 * HOUR - 1;
		expect(live(cookie)).toBe(true);
		clock.t = T0 + 12 * HOUR;
		expect(live(cookie)).toBe(false);
	});

	test("made while the clock was ahead, it ends once the clock is right again", async () => {
		const { clock, signIn, live } = await setup();
		clock.t = T0 + 24 * HOUR;
		const { cookie } = await signIn();
		// a small correction of the clock signs nobody out
		clock.t -= 30_000;
		expect(live(cookie)).toBe(true);
		clock.t = T0;
		expect(live(cookie)).toBe(false);
		clock.t = T0 + 24 * HOUR;
		expect(live(cookie)).toBe(false);
	});

	test("`neo gateway unlock` does not revive it, seen or not while locked", async () => {
		const { db, clock, signIn, live } = await setup();
		const seen = await signIn();
		const unseen = await signIn();
		setGatewayLocked(db, true, clock.t);
		expect(live(seen.cookie)).toBe(false);
		setGatewayLocked(db, false, clock.t);
		expect(live(seen.cookie)).toBe(false);
		expect(live(unseen.cookie)).toBe(false);
	});

	test("is refused when its mark cannot be read", async () => {
		const { db, signIn, live } = await setup();
		const { cookie } = await signIn();
		db.$client.exec("ALTER TABLE session_transport RENAME TO gone");
		expect(live(cookie)).toBe(false);
		db.$client.exec("ALTER TABLE gone RENAME TO session_transport");
		expect(live(cookie)).toBe(true);
	});
});

describe("a sign-in over https or from this machine", () => {
	test("stays when the gateway has a certificate", async () => {
		const { db, clock, signIn, live } = await setup();
		const https = await signIn({ secure: true, plainHttp: false });
		const tunnel = await signIn({ ip: "127.0.0.1" });
		// `NEO_COOKIE_SECURE=false` behind https: the cookie says nothing about the way the request came.
		const behind = await signIn({ secure: false, plainHttp: false });
		clock.t = T0 + 13 * HOUR;
		setGatewayLocked(db, true, clock.t);
		for (const s of [https, tunnel, behind]) expect(live(s.cookie)).toBe(true);
	});

	test("what counts as plain http from another machine", () => {
		expect(overPlainHttp("http://192.168.1.10:8080", AWAY)).toBe(true);
		expect(overPlainHttp("https://neo.example.com", AWAY)).toBe(false);
		// `ssh -L`
		expect(overPlainHttp("http://127.0.0.1:8080", "127.0.0.1")).toBe(false);
		expect(overPlainHttp("http://localhost:8080", "::1")).toBe(false);
		// a proxy on this machine that answers an address of the network over http
		expect(overPlainHttp("http://192.168.1.10", "127.0.0.1")).toBe(true);
		// an address of another machine that names a loopback page
		expect(overPlainHttp("http://127.0.0.1:8080", AWAY)).toBe(true);
		expect(overPlainHttp(undefined, AWAY)).toBe(true);
		expect(overPlainHttp("nonsense", "127.0.0.1")).toBe(true);
	});
});

describe("over the app", () => {
	const LAN_ORIGIN = "http://192.168.1.10:8080";
	const HTTPS = "https://neo.example.com";

	async function app() {
		const db = openDb(":memory:");
		runMigrations(db);
		const auth = createAuth(db, { now: () => T0 });
		const built = await createApp({
			db,
			auth,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => T0,
			config: {
				origins: [LAN_ORIGIN, HTTPS],
				features: ["home"],
				version: "9.9.9",
				cookieSecure: "auto",
			},
		});
		cleanup.push(async () => {
			await built.close();
			db.$client.close();
		});
		await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
		const marks = () =>
			db.$client.prepare("select session_id from session_transport").all()
				.length;
		const signIn = async (origin: string, remoteAddress: string) => {
			const res = await built.inject({
				method: "POST",
				url: "/trpc/auth.login",
				remoteAddress,
				headers: {
					origin,
					cookie: knownDevice(auth),
					"content-type": "application/json",
				},
				payload: JSON.stringify({ password: PASSWORD }),
			});
			expect(res.statusCode).toBe(200);
			expect(sessionCookieOf(res.headers["set-cookie"])).toBeDefined();
		};
		return { signIn, marks };
	}

	test("the page's address and the client's say how a sign-in came", async () => {
		const { signIn, marks } = await app();
		await signIn(HTTPS, AWAY);
		expect(marks()).toBe(0);
		await signIn(LAN_ORIGIN, AWAY);
		expect(marks()).toBe(1);
	});
});
