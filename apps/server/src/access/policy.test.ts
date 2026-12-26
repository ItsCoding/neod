import { applyPreset, presetOf } from "@neo/shared";
import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, setting } from "../db/schema.js";
import type { Network } from "./network.js";
import {
	APP_IDS,
	APP_LABELS,
	decide,
	type Level,
	type Policy,
	PRESET,
	readPolicy,
	refusalMessage,
	SIGNIN_DEFAULTS,
	saveGuard,
	validatePolicy,
	writePolicy,
} from "./policy.js";

const freshDb = () => {
	const db = openDb(":memory:");
	runMigrations(db);
	return db;
};
const copy = (): Policy => structuredClone(PRESET);

describe("PRESET", () => {
	test("has every app, and the table of the spec", () => {
		expect(Object.keys(PRESET.levels).sort()).toEqual([...APP_IDS].sort());
		expect(PRESET.levels.hostTerminal).toEqual({
			lan: "full",
			tailscale: "full",
			internet: "hidden",
		});
		expect(PRESET.levels.files).toEqual({
			lan: "full",
			tailscale: "full",
			internet: "full",
		});
		expect(PRESET.levels.drop.internet).toBe("full");
		expect(PRESET.levels.publishing.tailscale).toBe("view");
		expect(PRESET.levels.settings.internet).toBe("hidden");
		expect(PRESET.levels.assistant.tailscale).toBe("full");
		expect(PRESET.levels.serviceApps.tailscale).toBe("full");
	});

	test("no cell is the gone `code` level", () => {
		for (const app of APP_IDS)
			for (const level of Object.values(PRESET.levels[app]))
				expect(["hidden", "view", "full"]).toContain(level);
	});

	test("carries the sign-in defaults of the spec", () => {
		expect(PRESET.signin).toEqual({
			lan: {
				allowed: true,
				newDevices: "device-button",
				idleMinutes: null,
				maxHours: 168,
				passkeyOnly: false,
			},
			tailscale: {
				allowed: true,
				newDevices: "cli",
				idleMinutes: 10,
				maxHours: 12,
				passkeyOnly: false,
			},
			internet: {
				allowed: false,
				newDevices: "none",
				idleMinutes: 10,
				maxHours: 12,
				passkeyOnly: false,
			},
		});
		expect(PRESET.signin).toEqual(SIGNIN_DEFAULTS);
		expect(PRESET.signin).not.toBe(SIGNIN_DEFAULTS);
	});

	test("is itself a valid policy with the LAN settings cell full", () => {
		expect(validatePolicy(PRESET)).toEqual(PRESET);
		expect(PRESET.levels.settings.lan).toBe("full");
	});
});

describe("decide", () => {
	test("hidden refuses everything", () => {
		for (const kind of ["view", "change"] as const)
			expect(decide({ level: "hidden", kind })).toEqual({
				ok: false,
				reason: "hidden",
			});
	});
	test("view passes a view and refuses a change", () => {
		expect(decide({ level: "view", kind: "view" })).toEqual({ ok: true });
		expect(decide({ level: "view", kind: "change" })).toEqual({
			ok: false,
			reason: "view",
		});
	});
	test("full passes both", () => {
		for (const kind of ["view", "change"] as const)
			expect(decide({ level: "full", kind })).toEqual({ ok: true });
	});
	test("a level that is not one of the three refuses (fail closed)", () => {
		for (const kind of ["view", "change"] as const)
			expect(decide({ level: "code" as Level, kind })).toEqual({
				ok: false,
				reason: "hidden",
			});
	});
});

describe("refusalMessage", () => {
	test("the verbatim sentences", () => {
		expect(refusalMessage("docker", "internet", "hidden")).toBe(
			"Docker is not available from the Internet.",
		);
		expect(refusalMessage("publishing", "tailscale", "view")).toBe(
			"Publishing and names is view only from Tailscale. Changes need your LAN.",
		);
		expect(refusalMessage("files", "lan", "hidden")).toBe(
			"Files is not available from your LAN.",
		);
	});
	test("every app has a label", () => {
		for (const app of APP_IDS)
			expect(APP_LABELS[app].length).toBeGreaterThan(0);
	});
});

describe("validatePolicy", () => {
	test("rejects a missing app", () => {
		const p = copy();
		delete (p.levels as Record<string, unknown>).media;
		expect(validatePolicy(p)).toBeNull();
	});
	test("rejects a missing network", () => {
		const p = copy() as unknown as {
			levels: Record<string, Record<string, unknown>>;
		};
		delete (p.levels.files as Record<string, unknown>).internet;
		expect(validatePolicy(p)).toBeNull();
	});
	test("rejects an unknown level", () => {
		const p = copy();
		p.levels.files.tailscale = "write" as Level;
		expect(validatePolicy(p)).toBeNull();
	});
	test("rejects settings.lan other than full", () => {
		const p = copy();
		p.levels.settings.lan = "view";
		expect(validatePolicy(p)).toBeNull();
	});
	test("rejects the gone `code` level on a save", () => {
		const p = copy();
		p.levels.files.tailscale = "code" as Level;
		expect(validatePolicy(p)).toBeNull();
	});
	test("rejects bad CIDRs, too short ranges and more than 16", () => {
		const p = copy();
		p.extraLan = ["nope"];
		expect(validatePolicy(p)).toBeNull();
		p.extraLan = ["0.0.0.0/0"];
		expect(validatePolicy(p)).toBeNull();
		p.extraLan = ["::/0"];
		expect(validatePolicy(p)).toBeNull();
		p.extraLan = Array.from({ length: 17 }, (_, i) => `192.168.${i}.0/24`);
		expect(validatePolicy(p)).toBeNull();
		p.extraLan = Array.from({ length: 16 }, (_, i) => `192.168.${i}.0/24`);
		expect(validatePolicy(p)?.extraLan).toHaveLength(16);
	});
	test("rejects non-objects and drops unknown keys", () => {
		expect(validatePolicy(null)).toBeNull();
		expect(validatePolicy("x")).toBeNull();
		expect(validatePolicy({})).toBeNull();
		const p = { ...copy(), extra: 1 };
		expect(validatePolicy(p)).toEqual(PRESET);
	});
});

describe("validatePolicy: signin rules", () => {
	test("a save must carry a complete signin block", () => {
		const p = copy() as unknown as Record<string, unknown>;
		delete p.signin;
		expect(validatePolicy(p)).toBeNull();
		const q = copy();
		delete (q.signin as Partial<Policy["signin"]>).internet;
		expect(validatePolicy(q)).toBeNull();
		const r = copy();
		delete (r.signin.lan as Partial<Policy["signin"]["lan"]>).maxHours;
		expect(validatePolicy(r)).toBeNull();
	});
	test("the LAN stays on and takes new devices", () => {
		const p = copy();
		p.signin.lan.allowed = false;
		expect(validatePolicy(p)).toBeNull();
		const q = copy();
		q.signin.lan.newDevices = "none";
		expect(validatePolicy(q)).toBeNull();
		const r = copy();
		r.signin.lan.newDevices = "cli";
		expect(validatePolicy(r)?.signin.lan.newDevices).toBe("cli");
	});
	test("idleMinutes is 5 to 1440 or null", () => {
		for (const bad of [4, 1441, 0, -1, 10.5, Number.NaN, "10"]) {
			const p = copy();
			p.signin.tailscale.idleMinutes = bad as number;
			expect(validatePolicy(p), String(bad)).toBeNull();
		}
		for (const good of [5, 1440, null]) {
			const p = copy();
			p.signin.tailscale.idleMinutes = good;
			expect(validatePolicy(p)?.signin.tailscale.idleMinutes).toBe(good);
		}
	});
	test("maxHours is 1 to 720", () => {
		for (const bad of [0, 721, -3, 1.5, Number.NaN, undefined]) {
			const p = copy();
			p.signin.tailscale.maxHours = bad as number;
			expect(validatePolicy(p), String(bad)).toBeNull();
		}
		for (const good of [1, 720]) {
			const p = copy();
			p.signin.internet.maxHours = good;
			expect(validatePolicy(p)?.signin.internet.maxHours).toBe(good);
		}
	});
	test("an unknown newDevices value or a non-boolean allowed is refused", () => {
		const p = copy();
		p.signin.tailscale.newDevices = "all" as never;
		expect(validatePolicy(p)).toBeNull();
		const q = copy();
		q.signin.tailscale.allowed = "yes" as never;
		expect(validatePolicy(q)).toBeNull();
	});
	test("passkeyOnly must be a boolean: missing or another type is refused", () => {
		const p = copy();
		delete (p.signin.internet as Partial<Policy["signin"]["internet"]>)
			.passkeyOnly;
		expect(validatePolicy(p)).toBeNull();
		const q = copy();
		q.signin.tailscale.passkeyOnly = "yes" as never;
		expect(validatePolicy(q)).toBeNull();
	});
	test("passkeyOnly is never true on the LAN, and fine on Tailscale and the Internet", () => {
		const p = copy();
		p.signin.lan.passkeyOnly = true;
		expect(validatePolicy(p)).toBeNull();
		const q = copy();
		q.signin.tailscale.passkeyOnly = true;
		q.signin.internet.passkeyOnly = true;
		const ok = validatePolicy(q);
		expect(ok?.signin.tailscale.passkeyOnly).toBe(true);
		expect(ok?.signin.internet.passkeyOnly).toBe(true);
		expect(ok?.signin.lan.passkeyOnly).toBe(false);
	});
	test("unknown keys of a rule are dropped", () => {
		const p = copy() as unknown as {
			signin: Record<string, Record<string, unknown>>;
		};
		(p.signin.lan as Record<string, unknown>).extra = 1;
		expect(validatePolicy(p)).toEqual(PRESET);
	});
});

describe("saveGuard", () => {
	test("refuses a save that takes the saving network's settings below full", () => {
		const p = copy();
		p.levels.settings.tailscale = "view";
		expect(saveGuard(p, "tailscale")).toBe(
			"This would stop you from changing the policy from Tailscale.",
		);
		p.levels.settings.tailscale = "hidden";
		expect(saveGuard(p, "tailscale")).toBe(
			"This would stop you from changing the policy from Tailscale.",
		);
		p.levels.settings.internet = "view";
		expect(saveGuard(p, "internet")).toBe(
			"This would stop you from changing the policy from the Internet.",
		);
	});
	test("allows settings full on the saving network", () => {
		const p = copy();
		p.levels.settings.tailscale = "full";
		expect(saveGuard(p, "tailscale")).toBeNull();
	});
	test("asks nothing about two-factor authentication any more", () => {
		// The old rule refused newly chosen `code` cells without TOTP; the level and the rule are gone.
		expect(saveGuard(copy(), "lan")).toBeNull();
		const p = copy();
		p.levels.docker.tailscale = "full";
		expect(saveGuard(p, "lan")).toBeNull();
	});
	test("a save that removes the extra range the saver is on is refused: they would land on a network whose Settings is hidden", () => {
		const next = copy();
		next.extraLan = [];
		// The saver is on the LAN through the range that is being removed: under the new ranges they are the Internet.
		const reclassify = (extraLan: readonly string[]): Network =>
			extraLan.includes("192.168.9.0/24") ? "lan" : "internet";
		expect(saveGuard(next, "lan", reclassify)).toBe(
			"This would stop you from changing the policy from your LAN.",
		);
		const keep = copy();
		keep.extraLan = ["192.168.9.0/24"];
		expect(saveGuard(keep, "lan", reclassify)).toBeNull();
	});

	test("a save that removes the saver's extra range and lands them where sign-in is off is refused like the direct case", () => {
		const next = copy();
		next.extraLan = [];
		// Settings stays reachable on the Internet in this policy, but sign-in there is off.
		next.levels.settings.internet = "full";
		next.signin.internet.allowed = false;
		const reclassify = (extraLan: readonly string[]): Network =>
			extraLan.includes("192.168.9.0/24") ? "lan" : "internet";
		expect(saveGuard(next, "lan", reclassify)).toBe(
			"This would stop you from signing in from the Internet.",
		);
		// With sign-in on there they land on a network they can sign in from: allowed.
		next.signin.internet.allowed = true;
		expect(saveGuard(next, "lan", reclassify)).toBeNull();
		// Their own network, unchanged, is judged as before.
		next.signin.lan.allowed = false;
		expect(saveGuard(next, "lan", reclassify)).toBe(
			"This would stop you from signing in from your LAN.",
		);
	});

	test("refuses a save that switches sign-in off for the saving network", () => {
		const p = copy();
		p.levels.settings.tailscale = "full";
		p.signin.tailscale.allowed = false;
		expect(saveGuard(p, "tailscale")).toBe(
			"This would stop you from signing in from Tailscale.",
		);
		const q = copy();
		q.levels.settings.internet = "full";
		q.signin.internet.allowed = false;
		expect(saveGuard(q, "internet")).toBe(
			"This would stop you from signing in from the Internet.",
		);
	});
	test("switching sign-in off for another network is fine", () => {
		const p = copy();
		p.signin.tailscale.allowed = false;
		expect(saveGuard(p, "lan")).toBeNull();
		p.levels.settings.internet = "full";
		p.signin.internet.allowed = true;
		expect(saveGuard(p, "internet")).toBeNull();
	});

	test("a save from the LAN is fine", () => {
		const p = copy();
		p.levels.settings.tailscale = "hidden";
		expect(saveGuard(p, "lan")).toBeNull();
	});
});

describe("readPolicy / writePolicy", () => {
	test("an empty database reads as the preset", () => {
		expect(readPolicy(freshDb())).toEqual(PRESET);
	});
	test("round trip, with an audit row naming the changed cells", () => {
		const db = freshDb();
		const p = copy();
		p.levels.docker.tailscale = "hidden";
		p.extraLan = ["192.168.9.0/24"];
		writePolicy(db, p, "owner", 1234, { ip: "10.0.0.2" });
		expect(readPolicy(db)).toEqual(p);
		const rows = db.select().from(audit).all();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			action: "access.policy.changed",
			actor: "owner",
			ts: 1234,
			ip: "10.0.0.2",
		});
		expect(rows[0]?.detail).toEqual({
			changes: ["docker.tailscale: view -> hidden", "extraLan: 192.168.9.0/24"],
		});
	});
	test("a write that names the policy it started from is refused once another one is stored", () => {
		const db = freshDb();
		const theirs = copy();
		theirs.levels.docker.tailscale = "hidden";
		writePolicy(db, theirs, "owner", 1);
		const mine = copy();
		mine.levels.notes.tailscale = "view";
		expect(() => writePolicy(db, mine, "owner", 2, { base: copy() })).toThrow(
			/changed elsewhere/,
		);
		// nothing stored, nothing audited
		expect(readPolicy(db)).toEqual(theirs);
		expect(db.select().from(audit).all()).toHaveLength(1);
		writePolicy(db, mine, "owner", 3, { base: theirs });
		expect(readPolicy(db)).toEqual(mine);
	});
	test("garbage stored reads as the preset", () => {
		const db = freshDb();
		db.insert(setting)
			.values({ key: "access.policy", value: { levels: 5 }, updatedAt: 1 })
			.run();
		expect(readPolicy(db)).toEqual(PRESET);
		db.update(setting)
			.set({ value: "oops" })
			.where(eq(setting.key, "access.policy"))
			.run();
		expect(readPolicy(db)).toEqual(PRESET);
	});
	test("refuses to store an invalid policy", () => {
		const p = copy();
		p.levels.settings.lan = "hidden";
		expect(() => writePolicy(freshDb(), p, "owner", 1)).toThrow();
	});
	test("refuses to store a policy without the network app", () => {
		const p = copy() as unknown as {
			levels: Record<string, unknown>;
		};
		delete p.levels.network;
		expect(() =>
			writePolicy(freshDb(), p as unknown as Policy, "owner", 1),
		).toThrow();
	});

	// What an older install stored: no `network` row (and, below, no `notes` row either).
	const storeRaw = (
		db: ReturnType<typeof freshDb>,
		mutate: (p: Policy) => unknown,
	) => {
		const p = copy();
		p.levels.activity = { lan: "view", tailscale: "view", internet: "hidden" };
		p.levels.files = { lan: "full", tailscale: "full", internet: "hidden" };
		db.insert(setting)
			.values({ key: "access.policy", value: mutate(p), updatedAt: 1 })
			.run();
	};
	const without = (p: Policy, ...apps: string[]) => {
		const levels = { ...p.levels } as Record<string, unknown>;
		for (const app of apps) delete levels[app];
		return { ...p, levels };
	};

	test("a policy stored before the network app keeps its cells and gains network from activity", () => {
		const db = freshDb();
		storeRaw(db, (p) => without(p, "network"));
		const read = readPolicy(db);
		expect(Object.keys(read.levels)).toHaveLength(APP_IDS.length);
		expect(read.levels.files).toEqual({
			lan: "full",
			tailscale: "full",
			internet: "hidden",
		});
		expect(read.levels.activity).toEqual({
			lan: "view",
			tailscale: "view",
			internet: "hidden",
		});
		expect(read.levels.network).toEqual({
			lan: "view",
			tailscale: "view",
			internet: "hidden",
		});
		expect(read.levels.docker).toEqual(PRESET.levels.docker);
	});
	test("a stored policy missing notes and network takes notes from the preset and network from activity", () => {
		const db = freshDb();
		storeRaw(db, (p) => without(p, "notes", "network"));
		const read = readPolicy(db);
		expect(read.levels.notes).toEqual(PRESET.levels.notes);
		expect(read.levels.network).toEqual(read.levels.activity);
		expect(read.levels.files.internet).toBe("hidden");
	});
	test("an app a stored policy lacks is hidden on a network where every stored app is hidden", () => {
		const db = freshDb();
		const home = applyPreset(PRESET, "home");
		db.insert(setting)
			.values({
				key: "access.policy",
				value: without(home, "memory", "drop"),
				updatedAt: 1,
			})
			.run();
		const read = readPolicy(db);
		expect(read).toEqual(home);
		expect(presetOf(read)).toBe("home");
	});
	test("an app a stored policy lacks takes its recommended level where some stored app is not hidden", () => {
		const db = freshDb();
		const stored = applyPreset(PRESET, "home");
		stored.levels.notes.tailscale = "view";
		db.insert(setting)
			.values({
				key: "access.policy",
				value: without(stored, "memory"),
				updatedAt: 1,
			})
			.run();
		expect(readPolicy(db).levels.memory).toEqual({
			lan: PRESET.levels.memory.lan,
			tailscale: PRESET.levels.memory.tailscale,
			internet: "hidden",
		});
	});
	test("a stored policy with a malformed cell still reads as the preset", () => {
		const db = freshDb();
		storeRaw(db, (p) => {
			const raw = without(p, "network") as {
				levels: Record<string, Record<string, string>>;
			};
			raw.levels.files = { ...raw.levels.files, lan: "admin" } as never;
			return raw;
		});
		expect(readPolicy(db)).toEqual(PRESET);
	});
	test("a stored `code` cell reads as full; the rest of the policy stays", () => {
		const db = freshDb();
		storeRaw(db, (p) => {
			const raw = structuredClone(p) as unknown as {
				levels: Record<string, Record<string, string>>;
			};
			raw.levels.hostTerminal = {
				lan: "full",
				tailscale: "code",
				internet: "hidden",
			};
			raw.levels.files = { lan: "full", tailscale: "view", internet: "code" };
			return raw;
		});
		const read = readPolicy(db);
		expect(read.levels.hostTerminal.tailscale).toBe("full");
		expect(read.levels.files).toEqual({
			lan: "full",
			tailscale: "view",
			internet: "full",
		});
		expect(read.levels.docker).toEqual(PRESET.levels.docker);
	});
	test("a policy stored before the sign-in rules reads their defaults", () => {
		const db = freshDb();
		storeRaw(db, (p) => {
			const raw = { ...p } as Partial<Policy>;
			delete raw.signin;
			return raw;
		});
		expect(readPolicy(db).signin).toEqual(SIGNIN_DEFAULTS);
	});
	test("a partial or invalid sign-in block reads per network and per field as the defaults", () => {
		const db = freshDb();
		storeRaw(db, (p) => ({
			...p,
			signin: {
				// A valid change stays; an invalid field falls back to its own default only.
				tailscale: {
					allowed: true,
					newDevices: "all",
					idleMinutes: 30,
					maxHours: 9999,
				},
				// The LAN locks hold on read too.
				lan: { allowed: false, newDevices: "none", idleMinutes: 5 },
				// internet is absent.
			},
		}));
		const { signin } = readPolicy(db);
		expect(signin.tailscale).toEqual({
			allowed: true,
			newDevices: SIGNIN_DEFAULTS.tailscale.newDevices,
			idleMinutes: 30,
			maxHours: SIGNIN_DEFAULTS.tailscale.maxHours,
			passkeyOnly: false,
		});
		expect(signin.lan).toEqual({
			allowed: true,
			newDevices: SIGNIN_DEFAULTS.lan.newDevices,
			idleMinutes: 5,
			maxHours: SIGNIN_DEFAULTS.lan.maxHours,
			passkeyOnly: false,
		});
		expect(signin.internet).toEqual(SIGNIN_DEFAULTS.internet);
	});
	test("passkeyOnly: missing or not a boolean reads false, and the LAN always false", () => {
		const db = freshDb();
		storeRaw(db, (p) => ({
			...p,
			signin: {
				// A missing value, "yes" and a stored true on the LAN all read false; a real true stays.
				lan: { ...SIGNIN_DEFAULTS.lan, passkeyOnly: true },
				tailscale: { ...SIGNIN_DEFAULTS.tailscale, passkeyOnly: "yes" },
				internet: {
					allowed: true,
					newDevices: "cli",
					idleMinutes: 10,
					maxHours: 12,
					passkeyOnly: true,
				},
			},
		}));
		const { signin } = readPolicy(db);
		expect(signin.lan.passkeyOnly).toBe(false);
		expect(signin.tailscale.passkeyOnly).toBe(false);
		expect(signin.internet.passkeyOnly).toBe(true);
		const older = freshDb();
		storeRaw(older, (p) => ({
			...p,
			signin: {
				...SIGNIN_DEFAULTS,
				tailscale: {
					allowed: true,
					newDevices: "cli",
					idleMinutes: 10,
					maxHours: 12,
				},
			},
		}));
		expect(readPolicy(older).signin.tailscale.passkeyOnly).toBe(false);
	});
	test("the audit names a changed passkeyOnly", () => {
		const db = freshDb();
		const p = copy();
		p.signin.internet.passkeyOnly = true;
		writePolicy(db, p, "owner", 7);
		expect(db.select().from(audit).all()[0]?.detail).toEqual({
			changes: ["signin.internet.passkeyOnly: false -> true"],
		});
	});
	test("idleMinutes null is a value, not a missing field", () => {
		const db = freshDb();
		const p = copy();
		p.signin.tailscale.idleMinutes = null;
		writePolicy(db, p, "owner", 1);
		expect(readPolicy(db).signin.tailscale.idleMinutes).toBeNull();
	});
	test("the audit names the changed sign-in rules", () => {
		const db = freshDb();
		const p = copy();
		p.signin.tailscale.idleMinutes = 30;
		p.signin.internet.allowed = true;
		writePolicy(db, p, "owner", 7);
		expect(db.select().from(audit).all()[0]?.detail).toEqual({
			changes: [
				"signin.tailscale.idleMinutes: 10 -> 30",
				"signin.internet.allowed: false -> true",
			],
		});
	});
	test("the action can be named (the CLI reset)", () => {
		const db = freshDb();
		writePolicy(db, copy(), "cli", 5, { action: "access.reset" });
		expect(db.select().from(audit).all()[0]?.action).toBe("access.reset");
	});
});
