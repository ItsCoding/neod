import {
	DEFAULT_LOGIN_POLICY,
	type GatewayRoute,
	type RouteOwner,
	type RouteUpstream,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appAccess, appPerson } from "../db/schema.js";
import { RouteStore } from "../gateway/routes.js";
import { renewClient, saveClient } from "./clients.js";
import { giveAccess, mayOpen } from "./guest-access.js";

const MACHINE = "00000000-0000-4000-8000-000000000001";
const OTHER_MACHINE = "00000000-0000-4000-8000-000000000002";
const APP = "a1b2c3d4e5f6";

const AT: RouteUpstream = {
	host: "192.168.1.60",
	port: 2283,
	scheme: "http",
	tlsInsecure: false,
};

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function world() {
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	const routes = new RouteStore(db, () => 1_800_000_000_000);
	const guest = (name: string): string => {
		const id = `guest-${name}`;
		db.insert(appPerson)
			.values({
				id,
				kind: "guest",
				shortName: name,
				email: `${name}@example.com`,
				displayName: name,
				state: "active",
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
		return id;
	};
	const put = (
		owner: RouteOwner,
		label: string,
		upstream: RouteUpstream = AT,
		elsewhere?: boolean,
	): GatewayRoute =>
		routes.put({
			owner,
			label,
			upstream,
			access: { kind: "any" },
			...(elsewhere ? { elsewhere } : {}),
		});
	const give = (personId: string, route: GatewayRoute) =>
		giveAccess(db, 1, personId, route, {});
	return { db, routes, guest, put, give };
}

const machine = { kind: "machine", uuid: MACHINE } as const;
const otherMachine = { kind: "machine", uuid: OTHER_MACHINE } as const;
const custom = { kind: "app", id: APP } as const;
const name = { kind: "stack", id: "media", slot: "docs" } as const;

describe("a guest's right ends where an address becomes another one", () => {
	test("a machine on another port is another app; a new IP or another name keeps it", () => {
		const { db, guest, put, give } = world();
		const robin = guest("robin");
		give(robin, put(machine, "immich"));
		put(machine, "immich", { ...AT, host: "192.168.1.61" });
		put(machine, "photos", { ...AT, host: "192.168.1.61" });
		expect(mayOpen(db, robin, machine)).toBe(true);
		put(machine, "photos", { ...AT, host: "192.168.1.61", port: 2284 });
		expect(mayOpen(db, robin, machine)).toBe(false);
		// and back on the old port it is not given again by itself
		put(machine, "photos");
		expect(mayOpen(db, robin, machine)).toBe(false);
	});

	test("an address the caller knows to lead elsewhere is lost, another path on it is not", () => {
		const { db, guest, put, give } = world();
		const robin = guest("robin");
		give(robin, put(custom, "nas"));
		put(custom, "nas", { ...AT, port: 5001 });
		expect(mayOpen(db, robin, custom)).toBe(true);
		put(custom, "nas", AT, true);
		expect(mayOpen(db, robin, custom)).toBe(false);
	});

	test.each([
		["a machine", machine],
		["a custom app", custom],
	])("%s's removed address is lost, also when it is made again", (_, owner) => {
		const { db, routes, guest, put, give } = world();
		const robin = guest("robin");
		give(robin, put(owner, "immich"));
		routes.remove(owner);
		put(owner, "immich");
		expect(mayOpen(db, robin, owner)).toBe(false);
	});

	test("removing every address of a machine takes them all", () => {
		const { db, routes, guest, put, give } = world();
		const robin = guest("robin");
		give(robin, put(machine, "immich"));
		routes.removeAll("machine", MACHINE);
		expect(db.select().from(appAccess).all()).toEqual([]);
	});

	test("a stack's name that is only switched off keeps it", () => {
		const { db, routes, guest, put, give } = world();
		const robin = guest("robin");
		give(robin, put(name, "docs"));
		routes.remove(name);
		routes.removeAll("stack", "media");
		expect(mayOpen(db, robin, name)).toBe(true);
	});

	test("only that address: every guest loses it, the other apps stay", () => {
		const { db, guest, put, give } = world();
		const robin = guest("robin");
		const kim = guest("kim");
		const one = put(machine, "immich");
		const two = put(otherMachine, "grafana");
		for (const person of [robin, kim]) {
			give(person, one);
			give(person, two);
		}
		// a switched off guest loses it too: switching them on again must not open another app
		db.update(appPerson)
			.set({ state: "off" })
			.where(eq(appPerson.id, kim))
			.run();
		put(machine, "immich", { ...AT, port: 1 });
		expect(
			db
				.select()
				.from(appAccess)
				.all()
				.map((row) => `${row.personId} ${row.ownerRef}`)
				.sort(),
		).toEqual([`${kim} ${OTHER_MACHINE}`, `${robin} ${OTHER_MACHINE}`]);
	});

	test("a slot is one address; without a slot every address of the owner", () => {
		const { db, guest, put, give } = world();
		const robin = guest("robin");
		const other = { ...name, slot: "tv" };
		give(robin, put(name, "docs"));
		give(robin, put(other, "tv"));
		renewClient(db, "stack", "media", "docs");
		expect(mayOpen(db, robin, name)).toBe(false);
		expect(mayOpen(db, robin, other)).toBe(true);
		renewClient(db, "stack", "media");
		expect(mayOpen(db, robin, other)).toBe(false);
	});

	test("putting the old audience back does not give the right back", () => {
		const { db, guest, put, give } = world();
		const robin = guest("robin");
		saveClient(db, 1, name, {
			name: "docs",
			policy: DEFAULT_LOGIN_POLICY,
			enabled: true,
		});
		give(robin, put(name, "docs"));
		const undo = renewClient(db, "stack", "media", "docs");
		// the owner may have taken it away meanwhile: nothing is written back that was not asked for
		undo();
		expect(mayOpen(db, robin, name)).toBe(false);
	});
});
