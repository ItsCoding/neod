import { DEFAULT_LOGIN_POLICY, type TcpUpstream } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { clientOf, saveClient } from "../app-login/clients.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { appGrant, appPerson } from "../db/schema.js";
import { RouteStore } from "./routes.js";

const UPSTREAM: TcpUpstream = {
	host: "192.168.1.50",
	port: 3000,
	scheme: "http",
	tlsInsecure: false,
};
const ACCESS = { kind: "lan" } as const;
const UUID = "d4c2a6e0-8b52-4a3e-9b57-0a6d6f8f1c11";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function store() {
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	return new RouteStore(db, () => 1_800_000_000_000);
}

const stack = (id: string, slot?: string) =>
	slot === undefined
		? ({ kind: "stack", id } as const)
		: ({ kind: "stack", id, slot } as const);

describe("RouteStore slots", () => {
	test("two slots of one stack are two routes with their own labels", () => {
		const routes = store();
		const a = routes.put({
			owner: stack("media", "a"),
			label: "jellyfin",
			upstream: UPSTREAM,
			access: ACCESS,
		});
		const b = routes.put({
			owner: stack("media", "b"),
			label: "tv",
			upstream: { ...UPSTREAM, port: 4000 },
			access: ACCESS,
		});
		expect(a.id).not.toBe(b.id);
		expect(a.owner).toEqual({ kind: "stack", id: "media", slot: "a" });
		expect(routes.list().map((r) => r.label)).toEqual(["jellyfin", "tv"]);
		// a second put on the same slot updates that route, it does not add one
		const again = routes.put({
			owner: stack("media", "a"),
			label: "jellyfin2",
			upstream: UPSTREAM,
			access: ACCESS,
		});
		expect(again.id).toBe(a.id);
		expect(routes.list()).toHaveLength(2);
	});

	test("a machine owner has slots too", () => {
		const routes = store();
		routes.put({
			owner: { kind: "machine", uuid: UUID, slot: "x" },
			label: "one",
			upstream: UPSTREAM,
			access: ACCESS,
		});
		routes.put({
			owner: { kind: "machine", uuid: UUID, slot: "y" },
			label: "two",
			upstream: UPSTREAM,
			access: ACCESS,
		});
		expect(routes.allOf("machine", UUID).map((r) => r.label)).toEqual([
			"one",
			"two",
		]);
	});

	test("the same label in two slots of one stack is a CONFLICT", () => {
		const routes = store();
		routes.put({
			owner: stack("media", "a"),
			label: "same",
			upstream: UPSTREAM,
			access: ACCESS,
		});
		expect(() =>
			routes.put({
				owner: stack("media", "b"),
				label: "same",
				upstream: UPSTREAM,
				access: ACCESS,
			}),
		).toThrowError(/already in use/);
		// a slot-less put of the same stack also conflicts with a label held by a slot
		expect(() =>
			routes.put({
				owner: stack("media"),
				label: "same",
				upstream: UPSTREAM,
				access: ACCESS,
			}),
		).toThrowError(/already in use/);
		expect(routes.list()).toHaveLength(1);
	});

	test("remove takes exactly one slot", () => {
		const routes = store();
		for (const slot of ["a", "b"])
			routes.put({
				owner: stack("media", slot),
				label: `n-${slot}`,
				upstream: UPSTREAM,
				access: ACCESS,
			});
		expect(routes.remove(stack("media", "a"))).toBe(true);
		expect(routes.remove(stack("media", "a"))).toBe(false);
		expect(routes.list().map((r) => r.label)).toEqual(["n-b"]);
		// a remove without a slot is the slot "" and leaves "b" alone
		expect(routes.remove(stack("media"))).toBe(false);
		expect(routes.list()).toHaveLength(1);
	});

	test("removeAll takes every slot of the owner and counts them, and no other owner", () => {
		const routes = store();
		for (const slot of ["a", "b"])
			routes.put({
				owner: stack("media", slot),
				label: `n-${slot}`,
				upstream: UPSTREAM,
				access: ACCESS,
			});
		routes.put({
			owner: stack("other"),
			label: "other",
			upstream: UPSTREAM,
			access: ACCESS,
		});
		routes.put({
			owner: { kind: "machine", uuid: UUID },
			label: "vm",
			upstream: UPSTREAM,
			access: ACCESS,
		});
		expect(routes.removeAll("stack", "media")).toBe(2);
		expect(routes.removeAll("stack", "media")).toBe(0);
		expect(routes.list().map((r) => r.label)).toEqual(["other", "vm"]);
	});

	test("a route put without a slot is found without a slot and not with one", () => {
		const routes = store();
		const put = routes.put({
			owner: stack("media"),
			label: "plain",
			upstream: UPSTREAM,
			access: ACCESS,
		});
		expect(put.owner).toEqual({ kind: "stack", id: "media" });
		expect(routes.byOwner(stack("media"))?.id).toBe(put.id);
		expect(routes.byOwner(stack("media", "a"))).toBeUndefined();
		routes.put({
			owner: stack("media", "a"),
			label: "slotted",
			upstream: UPSTREAM,
			access: ACCESS,
		});
		expect(routes.byOwner(stack("media"))?.label).toBe("plain");
		expect(routes.byOwner(stack("media", "a"))?.label).toBe("slotted");
	});

	test("allOf lists the routes of one owner sorted by label", () => {
		const routes = store();
		for (const [slot, label] of [
			["b", "zeta"],
			["a", "alpha"],
		] as const)
			routes.put({
				owner: stack("media", slot),
				label,
				upstream: UPSTREAM,
				access: ACCESS,
			});
		routes.put({
			owner: stack("other"),
			label: "mid",
			upstream: UPSTREAM,
			access: ACCESS,
		});
		expect(routes.allOf("stack", "media").map((r) => r.label)).toEqual([
			"alpha",
			"zeta",
		]);
		expect(routes.allOf("stack", "none")).toEqual([]);
	});
});

describe("RouteStore and an address that asks for sign-in with neod", () => {
	let db: Db;
	const store = () => {
		db = openDb(":memory:");
		runMigrations(db);
		cleanup.push(() => db.$client.close());
		return new RouteStore(db, () => 1);
	};
	const grantRow = (routeId: string) =>
		db
			.insert(appGrant)
			.values({
				id: "g1",
				tokenHash: "h",
				kind: "login",
				personId: db.select().from(appPerson).get()?.id as string,
				sessionId: null,
				routeId,
				clientId: null,
				host: "wiki.lab.example.test",
				subject: "s",
				network: "lan",
				createdAt: 1,
				expiresAt: 2,
				lastSeenAt: 1,
			})
			.run();
	const put = (
		routes: RouteStore,
		over: Partial<Parameters<RouteStore["put"]>[0]> = {},
	) =>
		routes.put({
			owner: stack("wiki"),
			label: "wiki",
			upstream: UPSTREAM,
			access: ACCESS,
			...over,
		});

	test("nothing replaces `login` unasked, so an edit that only knows open or desktop-only cannot open it", () => {
		const routes = store();
		const { id } = put(routes, { auth: "login" });
		for (const auth of ["none", "neo"] as const) {
			expect(() => routes.setAuth(id, auth)).toThrow(/sign-in with neod/);
			expect(() => put(routes, { auth, label: "wiki2" })).toThrow(
				/sign-in with neod/,
			);
		}
		expect(routes.list()).toMatchObject([{ label: "wiki", auth: "login" }]);
	});

	test("moved without a choice it keeps `login`; only a call that may open it takes it off", () => {
		const routes = store();
		const { id } = put(routes, { auth: "login" });
		expect(put(routes, { label: "wiki2" }).auth).toBe("login");
		expect(routes.setAuth(id, "neo", { widen: true }).auth).toBe("neo");
		expect(routes.setAuth(id, "none").auth).toBe("none");
	});

	test("an address made `login` gets its rules of sign-in, the strict ones", () => {
		const routes = store();
		put(routes, { auth: "login" });
		expect(clientOf(db, stack("wiki"))).toMatchObject({
			name: "wiki",
			policy: DEFAULT_LOGIN_POLICY,
		});
	});

	test("its rules are called by the name the address has now", () => {
		const routes = store();
		put(routes, { auth: "login" });
		const name = () => clientOf(db, stack("wiki"))?.name;
		put(routes, { label: "handbook" });
		expect(name()).toBe("handbook");
		routes.remove(stack("wiki"));
		put(routes, { auth: "login", label: "notes" });
		expect(name()).toBe("notes");
	});

	test("rules that were set stay, also switched off", () => {
		const routes = store();
		saveClient(db, 1, stack("wiki"), {
			name: "Wiki",
			policy: { ...DEFAULT_LOGIN_POLICY, require: "passkey" },
			enabled: false,
		});
		put(routes, { auth: "login" });
		expect(clientOf(db, stack("wiki"))).toBeNull();
	});

	test("opened, an address keeps no grant at all; narrowed to the desktop it keeps those of the desktop", () => {
		const routes = store();
		const { id } = put(routes, { auth: "neo" });
		const kinds = () =>
			db
				.select()
				.from(appGrant)
				.all()
				.map((g) => g.kind);
		const desktop = () => {
			db.delete(appGrant).run();
			grantRow(id);
			db.update(appGrant).set({ kind: "desktop" }).run();
		};
		desktop();
		routes.setAuth(id, "login");
		routes.setAuth(id, "neo", { widen: true });
		expect(kinds()).toEqual(["desktop"]);
		for (const open of [
			() => routes.setAuth(id, "none"),
			() => put(routes, { auth: "none" }),
		]) {
			routes.setAuth(id, "neo");
			desktop();
			open();
			expect(kinds()).toEqual([]);
		}
	});

	test("taken off `login`, its open paths and the home network's pass are gone, and so are its sign-ins", () => {
		const routes = store();
		const { id } = put(routes, { auth: "login" });
		saveClient(db, 1, stack("wiki"), {
			name: "Wiki",
			policy: {
				require: "passkey",
				tellApp: false,
				skipLan: true,
				openPaths: ["/api/*"],
			},
			enabled: true,
		});
		grantRow(id);
		routes.setAuth(id, "neo", { widen: true });
		expect(db.select().from(appGrant).all()).toEqual([]);
		routes.setAuth(id, "login");
		expect(clientOf(db, stack("wiki"))?.policy).toEqual({
			require: "passkey",
			tellApp: false,
			skipLan: false,
			openPaths: [],
		});
	});
});

describe("a change to an address is written whole or not at all", () => {
	const LOGIN = DEFAULT_LOGIN_POLICY;
	const owner = { kind: "machine", uuid: UUID, slot: "x" } as const;

	/** A machine's address with sign-in; the database refuses `what` from here on, as a crash at that point would. */
	function broken(what: string) {
		const db = openDb(":memory:");
		runMigrations(db);
		cleanup.push(() => db.$client.close());
		const routes = new RouteStore(db, () => 1_800_000_000_000);
		const { id } = routes.put({
			owner,
			label: "dev",
			upstream: UPSTREAM,
			access: ACCESS,
			auth: "login",
		});
		saveClient(db, 1, owner, {
			name: "dev",
			policy: { ...LOGIN, skipLan: true },
			enabled: true,
		});
		const client = () => clientOf(db, owner);
		const before = { id: client()?.id, routes: routes.list() };
		db.$client.exec(
			`create trigger crash before ${what} begin select raise(abort, 'crash'); end`,
		);
		return { db, routes, id, client, before };
	}

	test("a moved address and the new id of its passes", () => {
		const w = broken("update on gateway_route");
		expect(() =>
			w.routes.put({
				owner,
				label: "dev",
				upstream: { ...UPSTREAM, port: 4000 },
				access: ACCESS,
			}),
		).toThrow("crash");
		expect(w.client()?.id).toBe(w.before.id);
		expect(w.routes.list()).toEqual(w.before.routes);
	});

	test("a removed address", () => {
		for (const remove of [
			(r: RouteStore) => r.remove(owner),
			(r: RouteStore) => r.removeAll("machine", UUID),
		]) {
			const w = broken("delete on gateway_route");
			expect(() => remove(w.routes)).toThrow("crash");
			expect(w.client()?.id).toBe(w.before.id);
		}
	});

	test("who may open it, and what the old value opened", () => {
		const w = broken("update on app_client");
		expect(() => w.routes.setAuth(w.id, "neo", { widen: true })).toThrow(
			"crash",
		);
		expect(w.routes.list()).toEqual(w.before.routes);
		expect(w.client()?.policy.skipLan).toBe(true);
	});
});
