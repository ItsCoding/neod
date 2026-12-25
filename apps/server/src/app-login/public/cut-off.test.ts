import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { createSoftAuthenticator } from "../../../test/webauthn.js";
import { signEverybodyOut } from "../../auth/sign-outs.js";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { appPerson } from "../../db/schema.js";
import { RouteStore } from "../../gateway/routes.js";
import { applyGone, goneFileOf, writeGone } from "../gone.js";
import {
	awayOf,
	endAccess,
	giveAccess,
	takeAccess,
	takeAway,
} from "../guest-access.js";
import { createGuestPasskeys } from "../guest-passkeys.js";
import { createGuests } from "../guests.js";
import { createRecords } from "./records.js";

// What the public sign-in gave a guest (its session, its codes and tokens) ends when the owner takes something from them.

const T0 = 1_800_000_000_000;
const by = { actor: "owner" };
const HOME = "https://login.lab.example.net";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function world() {
	const dir = mkdtempSync(join(tmpdir(), "neo-cut-off-"));
	const path = join(dir, "neo.db");
	const db = openDb(path);
	cleanup.push(() => {
		db.$client.close();
		rmSync(dir, { recursive: true, force: true });
	});
	runMigrations(db);
	db.update(appPerson)
		.set({ email: "sam@example.com", updatedAt: 1 })
		.where(eq(appPerson.kind, "owner"))
		.run();
	const clock = () => T0;
	const guests = createGuests(db, clock);
	const records = createRecords(db, clock);
	const route = new RouteStore(db, clock).put({
		owner: { kind: "stack", id: "immich" },
		label: "immich",
		upstream: {
			host: "192.168.1.60",
			port: 80,
			scheme: "http",
			tlsInsecure: false,
		},
		access: { kind: "any" },
		auth: "login",
	});
	const guest = (shortName: string) => {
		const made = guests.add(
			{ name: shortName, email: `${shortName}@example.com`, shortName },
			by,
		);
		db.update(appPerson)
			.set({ state: "active" })
			.where(eq(appPerson.id, made.id))
			.run();
		giveAccess(db, T0, made.id, route, by);
		return made;
	};
	const robin = guest("robin");
	const kim = guest("kim");
	/** A sign-in session and a token of `who`; true while either is still there. */
	const signedIn = (who: string) => {
		records.upsert("Session", `s-${who}`, { accountId: who }, 600);
		records.upsert(
			"AccessToken",
			`t-${who}`,
			{ accountId: who, clientId: "app" },
			300,
		);
		return () =>
			records.find("Session", `s-${who}`) !== null ||
			records.find("AccessToken", `t-${who}`) !== null;
	};
	return {
		db,
		path,
		guests,
		records,
		route,
		robin: robin.id,
		kim: kim.id,
		link: robin,
		signedIn,
	};
}

describe("what the public sign-in gave a guest ends", () => {
	test("when the guest is switched off, and switching on again wakes none of it", () => {
		const w = world();
		const robin = w.signedIn(w.robin);
		const kim = w.signedIn(w.kim);
		w.guests.switchOff(w.robin, by);
		expect(robin()).toBe(false);
		expect(kim()).toBe(true);
		w.guests.switchOn(w.robin, by);
		expect(robin()).toBe(false);
	});

	test("when the guest is removed", () => {
		const w = world();
		const robin = w.signedIn(w.robin);
		const kim = w.signedIn(w.kim);
		w.guests.remove(w.robin, by);
		expect(robin()).toBe(false);
		expect(kim()).toBe(true);
	});

	test("when the guest is signed out everywhere", () => {
		const w = world();
		const robin = w.signedIn(w.robin);
		w.guests.signOutEverywhere(w.robin, by);
		expect(robin()).toBe(false);
	});

	test("when an app is taken from them", () => {
		const w = world();
		const robin = w.signedIn(w.robin);
		const kim = w.signedIn(w.kim);
		takeAccess(w.db, T0, w.robin, w.route, by);
		expect(robin()).toBe(false);
		expect(kim()).toBe(true);
	});

	test("when an app that waits for its address is taken from them", () => {
		const w = world();
		// the address is gone, the right still there
		new RouteStore(w.db, () => T0).remove(w.route.owner);
		const robin = w.signedIn(w.robin);
		const [away] = awayOf(w.db, w.robin, []);
		takeAway(w.db, T0, w.robin, away?.key as string, [], by);
		expect(robin()).toBe(false);
	});

	test("when an address is taken from everybody because it leads elsewhere now", () => {
		const w = world();
		const robin = w.signedIn(w.robin);
		const kim = w.signedIn(w.kim);
		endAccess(w.db, "stack", "immich");
		expect(robin()).toBe(false);
		expect(kim()).toBe(false);
	});

	test("when one of their passkeys is removed", async () => {
		const w = world();
		const passkeys = createGuestPasskeys(w.db, {
			now: () => T0,
			rpId: () => "example.net",
			origin: () => HOME,
		});
		const made = w.guests.add(
			{ name: "lee", email: "lee@example.com", shortName: "lee" },
			by,
		);
		const open = w.guests.invitation(made.secret);
		if (!open || "closed" in open) throw new Error("no invitation");
		const options = await passkeys.registrationOptions(made.id);
		const { passkeyId } = await passkeys.register(
			open.inviteId,
			"Phone",
			options.challenge,
			createSoftAuthenticator().register(options, { origin: HOME }),
		);
		const lee = w.signedIn(made.id);
		passkeys.remove(made.id, passkeyId, by, { keepOne: false });
		expect(lee()).toBe(false);
	});

	test("in a restore: every record of an older database is gone", () => {
		const w = world();
		w.signedIn(w.robin);
		w.signedIn(w.kim);
		// the restore works on a database nobody has open
		w.db.$client.close();
		expect(signEverybodyOut(w.path, T0)).toBeNull();
		const after = openDb(w.path);
		cleanup.unshift(() => after.$client.close());
		const records = createRecords(after, () => T0);
		for (const who of [w.robin, w.kim]) {
			expect(records.find("Session", `s-${who}`)).toBeNull();
			expect(records.find("AccessToken", `t-${who}`)).toBeNull();
		}
	});

	test("in a restore that brings back somebody who was switched off since", () => {
		const w = world();
		const file = goneFileOf(w.db) as string;
		w.guests.switchOff(w.robin, by);
		writeGone(w.db, file);
		// as an older database has it: the guest active, with a session
		w.db
			.update(appPerson)
			.set({ state: "active" })
			.where(eq(appPerson.id, w.robin))
			.run();
		const robin = w.signedIn(w.robin);
		expect(applyGone(w.db, file, T0)).toBe(1);
		expect(robin()).toBe(false);
	});
});
