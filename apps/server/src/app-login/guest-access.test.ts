import type { GatewayRoute, RouteAuth, RouteOwner } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appAccess, appClient, appPerson, audit } from "../db/schema.js";
import { RouteStore } from "../gateway/routes.js";
import {
	accessOf,
	giveAccess,
	guestsOf,
	guestsWithAccess,
	mayOpen,
	shareable,
	takeAccess,
} from "./guest-access.js";
import { createGuests } from "./guests.js";

const T0 = 1_800_000_000_000;
const by = { actor: "owner" };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const upstream = {
	host: "192.168.1.60",
	port: 80,
	scheme: "http" as const,
	tlsInsecure: false,
};

function world() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	db.update(appPerson)
		.set({ shortName: "sam", email: "sam@example.com", updatedAt: 1 })
		.where(eq(appPerson.kind, "owner"))
		.run();
	const guests = createGuests(db, () => T0);
	const routes = new RouteStore(db, () => T0);
	const address = (
		owner: RouteOwner,
		label: string,
		auth: RouteAuth = "login",
	) => routes.put({ owner, label, upstream, access: { kind: "any" }, auth });
	const immich: RouteOwner = { kind: "stack", id: "immich" };
	const robin = guests.add(
		{ name: "Robin", email: "robin@example.com", shortName: "robin" },
		by,
	).id;
	const owner = db
		.select()
		.from(appPerson)
		.where(eq(appPerson.kind, "owner"))
		.get()?.id as string;
	const active = (id: string) =>
		db
			.update(appPerson)
			.set({ state: "active" })
			.where(eq(appPerson.id, id))
			.run();
	return { db, guests, routes, address, immich, robin, owner, active };
}

const code = (run: () => unknown) => {
	try {
		run();
	} catch (error) {
		return (error as { code?: string }).code;
	}
	return "no error";
};

describe("which guest may open which address", () => {
	test("a new guest may open nothing", () => {
		const w = world();
		const route = w.address(w.immich, "immich");
		w.active(w.robin);
		expect(mayOpen(w.db, w.robin, w.immich)).toBe(false);
		expect(accessOf(w.db, w.robin, [route])).toEqual([]);
		expect(guestsWithAccess(w.db, w.immich)).toBe(0);
	});

	test("VS Code and the panel are never given", () => {
		const w = world();
		const app = w.address(w.immich, "immich");
		const code_ = w.address({ kind: "vscode", id: "host" }, "code", "neo");
		const panel: GatewayRoute = {
			...app,
			id: "panelpanel00",
			label: "neo",
			owner: { kind: "panel" },
		};
		expect(shareable([app, code_, panel])).toEqual([app]);
		for (const route of [code_, panel])
			expect(code(() => giveAccess(w.db, T0, w.robin, route, by))).toBe(
				"INVALID",
			);
		expect(w.db.select().from(appAccess).all()).toEqual([]);
	});

	// the same rules as a machine's: by the kind of the owner, never by what runs behind it
	test("the VS Code of a saved server is never given either, also not by a right that was written for it", () => {
		const w = world();
		const owner = { kind: "vscode" as const, id: "srv-0a1b2c3d" };
		const route = w.address(owner, "code-srv-0a1b2c3d", "neo");
		expect(shareable([route])).toEqual([]);
		expect(code(() => giveAccess(w.db, T0, w.robin, route, by))).toBe(
			"INVALID",
		);
		expect(mayOpen(w.db, w.robin, owner)).toBe(false);
		expect(accessOf(w.db, w.robin, w.routes.list())).toEqual([]);
	});

	test("giving an app leaves its address as it is", () => {
		const w = world();
		const route = w.address(w.immich, "immich", "neo");
		giveAccess(w.db, T0, w.robin, route, by);
		giveAccess(w.db, T0, w.robin, route, by);
		expect(w.db.select().from(appClient).all()).toEqual([]);
		expect(w.routes.byId(route.id)?.auth).toBe("neo");
		expect(w.db.select().from(appAccess).all()).toHaveLength(1);
		expect(accessOf(w.db, w.robin, w.routes.list())).toEqual([route]);
		const lines = w.db
			.select()
			.from(audit)
			.where(eq(audit.action, "guest.app.given"))
			.all();
		expect(lines[0]).toMatchObject({
			target: w.robin,
			detail: { route: route.id },
		});
	});

	test("a right stays when the address is removed and made again", () => {
		const w = world();
		const before = w.address(w.immich, "immich");
		w.active(w.robin);
		giveAccess(w.db, T0, w.robin, before, by);
		w.routes.remove(w.immich);
		const after = w.address(w.immich, "photos");
		expect(after.id).not.toBe(before.id);
		expect(mayOpen(w.db, w.robin, after.owner)).toBe(true);
		takeAccess(w.db, T0, w.robin, after, by);
		expect(mayOpen(w.db, w.robin, after.owner)).toBe(false);
	});

	test("one slot of a stack is not another", () => {
		const w = world();
		const web = w.address({ kind: "stack", id: "immich", slot: "a" }, "immich");
		w.address({ kind: "stack", id: "immich", slot: "b" }, "immich-admin");
		w.active(w.robin);
		giveAccess(w.db, T0, w.robin, web, by);
		expect(mayOpen(w.db, w.robin, web.owner)).toBe(true);
		expect(
			mayOpen(w.db, w.robin, { kind: "stack", id: "immich", slot: "b" }),
		).toBe(false);
		expect(mayOpen(w.db, w.robin, w.immich)).toBe(false);
	});

	test("no right for a guest who is invited, off or removed, and none for the owner's id", () => {
		const w = world();
		const route = w.address(w.immich, "immich");
		giveAccess(w.db, T0, w.robin, route, by);
		expect(mayOpen(w.db, w.robin, w.immich)).toBe(false);
		w.active(w.robin);
		expect(mayOpen(w.db, w.robin, w.immich)).toBe(true);
		w.guests.switchOff(w.robin, by);
		expect(mayOpen(w.db, w.robin, w.immich)).toBe(false);
		w.guests.remove(w.robin, by);
		expect(mayOpen(w.db, w.robin, w.immich)).toBe(false);
		expect(code(() => giveAccess(w.db, T0, w.robin, route, by))).toBe(
			"CONFLICT",
		);

		expect(code(() => giveAccess(w.db, T0, w.owner, route, by))).toBe(
			"NOT_FOUND",
		);
		w.db
			.insert(appAccess)
			.values({
				personId: w.owner,
				ownerKind: "stack",
				ownerRef: "immich",
				createdAt: T0,
			})
			.run();
		expect(mayOpen(w.db, w.owner, w.immich)).toBe(false);
	});

	test("a removed guest does not count", () => {
		const w = world();
		const route = w.address(w.immich, "immich");
		giveAccess(w.db, T0, w.robin, route, by);
		expect(guestsWithAccess(w.db, w.immich)).toBe(1);
		w.guests.switchOff(w.robin, by);
		expect(guestsWithAccess(w.db, w.immich)).toBe(1);
		w.guests.remove(w.robin, by);
		expect(guestsWithAccess(w.db, w.immich)).toBe(0);
	});

	test("an address's guests are every guest given it but removed ones", () => {
		const w = world();
		const route = w.address(w.immich, "immich");
		const kim = w.guests.add(
			{ name: "Kim", email: "kim@example.com", shortName: "kim" },
			by,
		).id;
		expect(guestsOf(w.db, w.immich)).toEqual([]);
		giveAccess(w.db, T0, w.robin, route, by);
		giveAccess(w.db, T0, kim, route, by);
		w.guests.switchOff(kim, by);
		expect(guestsOf(w.db, w.immich).sort()).toEqual([w.robin, kim].sort());
		w.guests.remove(kim, by);
		expect(guestsOf(w.db, w.immich)).toEqual([w.robin]);
		expect(guestsOf(w.db, { kind: "stack", id: "nas" })).toEqual([]);
	});

	test("no other call lets the guests of a desktop-only address in", () => {
		const w = world();
		const route = w.address(w.immich, "immich", "neo");
		giveAccess(w.db, T0, w.robin, route, by);
		expect(() => w.routes.setAuth(route.id, "login")).toThrow(/guests/);
		expect(() => w.address(w.immich, "immich", "login")).toThrow(/guests/);
		expect(w.routes.byId(route.id)?.auth).toBe("neo");
		// with the password step, as `network.gateway.route.set` has it
		expect(w.routes.setAuth(route.id, "login", { widen: true }).auth).toBe(
			"login",
		);
		// and nothing is asked of a sync that keeps it
		expect(w.address(w.immich, "immich", "login").auth).toBe("login");
	});

	test("without guests a desktop-only address takes a sign-in as before", () => {
		const w = world();
		const route = w.address(w.immich, "immich", "neo");
		expect(w.routes.setAuth(route.id, "login").auth).toBe("login");
	});
});
