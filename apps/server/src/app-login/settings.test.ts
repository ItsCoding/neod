import { DEFAULT_LOGIN_POLICY, type LoginPolicy } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appPerson, stack, stackRevision } from "../db/schema.js";
import { RouteStore } from "../gateway/routes.js";
import { appLoginAttention } from "./attention.js";
import { saveClient, storedClient } from "./clients.js";
import { giveAccess } from "./guest-access.js";
import { createGuests } from "./guests.js";
import { directPorts } from "./ports.js";
import { openings, planSignIn, type Reach, storeSignIn } from "./settings.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const login = (change: Partial<LoginPolicy> = {}): Reach => ({
	auth: "login",
	policy: { ...DEFAULT_LOGIN_POLICY, ...change },
});
const open: Reach = { auth: "none", policy: null };
const desktop: Reach = { auth: "neo", policy: null };

describe("what opens an address to more", () => {
	test.each([
		["off the sign-in to everyone", login(), open],
		["off the sign-in to desktop-only", login(), desktop],
		["desktop-only to everyone", desktop, open],
		["a passkey no longer asked", login({ require: "passkey" }), login()],
		["the home network passes", login(), login({ skipLan: true })],
		["a new open path", login(), login({ openPaths: ["/api/*"] })],
		[
			"a wider open path",
			login({ openPaths: ["/api/x"] }),
			login({ openPaths: ["/api/*"] }),
		],
		[
			"another open path for one that goes",
			login({ openPaths: ["/a"] }),
			login({ openPaths: ["/b"] }),
		],
		[
			"desktop-only to a sign-in the home network skips",
			desktop,
			login({ skipLan: true }),
		],
		[
			"desktop-only to a sign-in with an open path",
			desktop,
			login({ openPaths: ["/api/*"] }),
		],
	] as [string, Reach, Reach][])("%s", (_name, before, after) => {
		expect(openings(before, after)).not.toEqual([]);
	});

	test.each([
		["open to the sign-in, however lenient", open, login({ skipLan: true })],
		["desktop-only to the plain sign-in", desktop, login()],
		["a passkey asked", login(), login({ require: "passkey" })],
		["the home network asked again", login({ skipLan: true }), login()],
		[
			"an open path under one that stays",
			login({ openPaths: ["/api/*"] }),
			login({ openPaths: ["/api/x", "/api/v2/*"] }),
		],
		[
			"fewer open paths",
			login({ openPaths: ["/a", "/b"] }),
			login({ openPaths: ["/a"] }),
		],
		["telling the app", login(), login({ tellApp: true })],
		["open staying open", open, open],
		["open to desktop-only", open, desktop],
		["the sign-in unchanged", login(), login()],
	] as [string, Reach, Reach][])("not: %s", (_name, before, after) => {
		expect(openings(before, after)).toEqual([]);
	});
});

describe("an address that guests have", () => {
	function world(auth: "none" | "neo") {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		db.update(appPerson)
			.set({ email: "sam@example.com", updatedAt: 1 })
			.where(eq(appPerson.kind, "owner"))
			.run();
		const route = new RouteStore(db, () => 1).put({
			owner: { kind: "machine", uuid: "00000000-0000-4000-8000-000000000001" },
			label: "immich",
			upstream: {
				host: "192.168.1.60",
				port: 80,
				scheme: "http",
				tlsInsecure: false,
			},
			access: { kind: "any" },
			auth,
		});
		const { id } = createGuests(db, () => 1).add(
			{ name: "Robin", email: "robin@example.com", shortName: "robin" },
			{},
		);
		const plan = () => planSignIn(db, route, { id: route.id, auth: "login" });
		return { db, route, id, plan };
	}

	test("a desktop-only address with guests needs the password to ask for sign-in", () => {
		const w = world("neo");
		expect(w.plan().openings).toEqual([]);
		giveAccess(w.db, 1, w.id, w.route, {});
		expect(w.plan().openings).toEqual([
			"the guests you gave this address get in",
		]);
	});

	test("an open one does not", () => {
		const w = world("none");
		giveAccess(w.db, 1, w.id, w.route, {});
		expect(w.plan().openings).toEqual([]);
	});
});

describe("the ports that reach an app past the gateway", () => {
	const PORT = { service: "web", containerPort: 8000, hostPort: 8000 };
	function db() {
		const made = openDb(":memory:");
		cleanup.push(() => made.$client.close());
		runMigrations(made);
		return made;
	}
	function addStack(
		to: ReturnType<typeof db>,
		change: Partial<typeof stack.$inferInsert> = {},
	) {
		to.insert(stack)
			.values({
				id: "s1",
				name: "paperless",
				sourceKind: "inline",
				source: { kind: "inline" },
				tags: [],
				autoDeploy: {},
				restartPolicy: "unless-stopped",
				hooks: {},
				limits: {},
				createdAt: 1,
				updatedAt: 1,
				...change,
			} as typeof stack.$inferInsert)
			.run();
	}
	function deploy(
		to: ReturnType<typeof db>,
		overrideText: string | null,
		change: Record<string, unknown> = {},
	) {
		to.insert(stackRevision)
			.values({
				stackId: "s1",
				rev: 3,
				at: 1,
				trigger: "deploy",
				composeText: "",
				composeSha256: "",
				envPlain: {},
				secretKeys: [],
				overrideText,
				images: [],
				risks: [],
				result: "ok",
				...change,
			} as typeof stackRevision.$inferInsert)
			.run();
	}
	const owner = { kind: "stack", id: "s1" } as const;
	const RESET = "services:\n  web:\n    ports: !reset []\n";
	const PUBLISHED =
		'services:\n  web:\n    ports: !override\n      - "192.168.1.10:8000:8000"\n';

	test("a stack without a direct port has none", () => {
		const d = db();
		addStack(d, { deployedRev: 3 });
		deploy(d, RESET);
		expect(directPorts(d, owner)).toEqual({ seen: true, ports: [] });
	});

	test("a direct port that is only planned counts", () => {
		const d = db();
		addStack(d, { direct: PORT });
		expect(directPorts(d, owner)).toEqual({ seen: true, ports: [8000] });
	});

	test("one that was removed counts until the deploy that closes it", () => {
		const d = db();
		addStack(d, { direct: null, deployedRev: 3 });
		deploy(d, PUBLISHED);
		expect(directPorts(d, owner)).toEqual({ seen: true, ports: [8000] });
	});

	test("a stack with a network of its own, or on the host's, has ports neod cannot see", () => {
		for (const risk of [
			"network_driver|lan|macvlan",
			"network_mode_host|web",
		]) {
			const d = db();
			addStack(d, { deployedRev: 3 });
			deploy(d, RESET, { risks: [risk] });
			expect(directPorts(d, owner), risk).toEqual({ seen: false });
			// a port neod does know of is still said
			d.update(stack).set({ direct: PORT }).run();
			expect(directPorts(d, owner), risk).toEqual({
				seen: true,
				ports: [8000],
			});
		}
	});

	test("a deployed revision that is gone, or has no override file, is no sign of a closed port", () => {
		const gone = db();
		addStack(gone, { deployedRev: 3 });
		expect(directPorts(gone, owner)).toEqual({ seen: false });
		const bare = db();
		addStack(bare, { deployedRev: 3 });
		deploy(bare, null);
		expect(directPorts(bare, owner)).toEqual({ seen: false });
	});

	test("what a deploy after the deployed one publishes counts, also when it failed", () => {
		const d = db();
		addStack(d, { deployedRev: 3 });
		deploy(d, RESET);
		deploy(d, PUBLISHED, { rev: 4, result: "failed" });
		expect(directPorts(d, owner)).toEqual({ seen: true, ports: [8000] });
	});

	test("the owner's word about unseen ports goes when the address leads elsewhere or is removed", () => {
		const d = db();
		const routes = new RouteStore(d, () => 1);
		const device = {
			kind: "machine",
			uuid: "00000000-0000-4000-8000-000000000001",
		} as const;
		const put = (port: number, label = "dev") =>
			routes.put({
				owner: device,
				label,
				upstream: {
					host: "192.168.1.50",
					port,
					scheme: "http",
					tlsInsecure: false,
				},
				access: { kind: "any" },
			});
		const word = () =>
			saveClient(d, 1, device, {
				name: "dev",
				policy: DEFAULT_LOGIN_POLICY,
				enabled: true,
				portsConfirmed: true,
			});
		const holds = () => storedClient(d, device)?.portsConfirmed;
		put(3000);
		word();
		put(3000, "house");
		expect(holds()).toBe(true);
		put(3001, "house");
		expect(holds()).toBe(false);
		word();
		routes.remove(device);
		expect(holds()).toBe(false);
		word();
		put(3001);
		routes.removeAll("machine", device.uuid);
		expect(holds()).toBe(false);
	});

	test("no word is kept while neod sees the ports", () => {
		const d = db();
		addStack(d, { deployedRev: 3 });
		deploy(d, RESET);
		const route = { label: "paperless", owner } as never;
		storeSignIn(d, 1, route, DEFAULT_LOGIN_POLICY, true);
		expect(storedClient(d, owner)?.portsConfirmed).toBe(false);
	});

	test("a deployed file neod cannot read is no sign of a closed port", () => {
		const d = db();
		addStack(d, { deployedRev: 3 });
		deploy(d, "services: [unclosed");
		expect(directPorts(d, owner)).toEqual({ seen: false });
	});

	test("the overview names an app that is held back, and no other", () => {
		const d = db();
		addStack(d, { direct: PORT });
		const route = (auth: "login" | "none") =>
			({ id: "aaaaaaaaaaaa", label: "paperless", owner, auth }) as never;
		saveClient(d, 1, owner, {
			name: "Paperless",
			policy: { ...DEFAULT_LOGIN_POLICY, tellApp: true },
			enabled: true,
		});
		expect(appLoginAttention(d, [route("none")])).toEqual([]);
		expect(appLoginAttention(d, [route("login")])).toEqual([
			expect.objectContaining({
				id: "app-login-held:aaaaaaaaaaaa",
				detail: expect.stringContaining("direct port (8000)"),
				href: "/docker/paperless/publishing",
			}),
		]);
		d.update(stack).set({ direct: null }).run();
		expect(appLoginAttention(d, [route("login")])).toEqual([]);
	});

	test("the overview says so when the gateway did not load its configuration and an address has sign-in", () => {
		const d = db();
		addStack(d);
		const route = (auth: "login" | "none") =>
			({ id: "r1", label: "paperless", auth, owner }) as never;
		expect(appLoginAttention(d, [route("login")], true, false)).toEqual([]);
		expect(appLoginAttention(d, [route("none")], true, true)).toEqual([]);
		expect(appLoginAttention(d, [route("login")], true, true)).toEqual([
			expect.objectContaining({ id: "app-login-gateway", level: "warn" }),
		]);
		// a narrowed network range is not in force either, and shuts nobody out
		const [item] = appLoginAttention(d, [route("login")], true, true);
		expect(item?.detail).toContain("where it leads has changed");
		expect(item?.detail).not.toContain("something changed");
		expect(item?.detail).toContain("where you have narrowed who may reach it");
	});

	test("the overview says so when neod cannot sign", () => {
		const d = db();
		addStack(d);
		const route = (auth: "login" | "none") =>
			({ id: "aaaaaaaaaaaa", label: "paperless", owner, auth }) as never;
		const tell = (tellApp: boolean) =>
			saveClient(d, 1, owner, {
				name: "Paperless",
				policy: { ...DEFAULT_LOGIN_POLICY, tellApp },
				enabled: true,
			});
		tell(true);
		expect(appLoginAttention(d, [route("login")])).toEqual([]);
		expect(appLoginAttention(d, [route("login")], true)).toEqual([]);
		expect(appLoginAttention(d, [route("none")], false)).toEqual([]);
		expect(appLoginAttention(d, [route("login")], false)).toEqual([
			expect.objectContaining({
				id: "app-login-pass",
				level: "warn",
				detail: expect.stringContaining("sudo neo app-login rotate-key --now"),
			}),
		]);
		// neod reads secret.key at its start only, and the recovered one opens the old key again
		expect(appLoginAttention(d, [route("login")], false)[0]?.detail).toMatch(
			/secrets recover.*restart.*only if/,
		);
		tell(false);
		expect(appLoginAttention(d, [route("login")], false)).toEqual([]);
	});

	test("a machine's and a device's ports are not to be seen, nor those of a stack that is gone", () => {
		const d = db();
		for (const other of [
			{ kind: "machine", uuid: "00000000-0000-4000-8000-000000000001" },
			{ kind: "app", id: "a1" },
			{ kind: "stack", id: "gone" },
		] as const)
			expect(directPorts(d, other), other.kind).toEqual({ seen: false });
	});
});
