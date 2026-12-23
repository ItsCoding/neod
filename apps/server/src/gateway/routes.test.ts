import type { TcpUpstream } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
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

	test("`none` never replaces `login`, so an edit that only knows open or desktop-only cannot open it", () => {
		const routes = store();
		const { id } = put(routes, { auth: "login" });
		expect(() => routes.setAuth(id, "none")).toThrow(/sign-in with neod/);
		expect(() => put(routes, { auth: "none", label: "wiki2" })).toThrow(
			/sign-in with neod/,
		);
		expect(routes.list()).toMatchObject([{ label: "wiki", auth: "login" }]);
	});

	test("moved without a choice it keeps `login`, and it can be made desktop-only", () => {
		const routes = store();
		const { id } = put(routes, { auth: "login" });
		expect(put(routes, { label: "wiki2" }).auth).toBe("login");
		expect(routes.setAuth(id, "neo").auth).toBe("neo");
		expect(routes.setAuth(id, "none").auth).toBe("none");
	});
});
