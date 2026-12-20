import { beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { setting } from "../../db/schema.js";
import {
	forgetBridgeToken,
	issueBridgeToken,
	keepBothTokens,
	readOwnerCommands,
	restoreBridgeToken,
	snapshotBridgeToken,
	verifyBridgeToken,
	writeOwnerCommands,
} from "./tokens.js";

let db: Db;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
});

describe("bridge tokens", () => {
	it("stores only a hash and verifies the token it issued", () => {
		const token = issueBridgeToken(db, "host", 1);
		expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(JSON.stringify(db.select().from(setting).all())).not.toContain(
			token,
		);
		expect(verifyBridgeToken(db, "host", token)).toBe(true);
		expect(verifyBridgeToken(db, "vm1", token)).toBe(false);
		expect(verifyBridgeToken(db, "host", "")).toBe(false);
		expect(verifyBridgeToken(db, "host", `${token}x`)).toBe(false);
		const rotated = issueBridgeToken(db, "host", 2);
		expect(verifyBridgeToken(db, "host", token)).toBe(false);
		expect(verifyBridgeToken(db, "host", rotated)).toBe(true);
	});

	it("false when none is stored, and forgetting removes it", () => {
		expect(verifyBridgeToken(db, "host", "anything")).toBe(false);
		const token = issueBridgeToken(db, "host", 1);
		forgetBridgeToken(db, "host");
		expect(verifyBridgeToken(db, "host", token)).toBe(false);
	});

	it("a rotation can be taken back (the file on the machine still has the old token)", () => {
		const old = issueBridgeToken(db, "host", 1);
		const before = snapshotBridgeToken(db, "host");
		issueBridgeToken(db, "host", 2);
		restoreBridgeToken(db, "host", before);
		expect(verifyBridgeToken(db, "host", old)).toBe(true);
		restoreBridgeToken(db, "vm1", undefined);
		expect(snapshotBridgeToken(db, "vm1")).toBeUndefined();
	});

	it("an old token stays valid beside the new one until the new one is used", () => {
		const old = issueBridgeToken(db, "host", 1);
		const previous = snapshotBridgeToken(db, "host");
		const fresh = issueBridgeToken(db, "host", 2);
		keepBothTokens(db, "host", previous);
		expect(verifyBridgeToken(db, "host", old)).toBe(true);
		expect(verifyBridgeToken(db, "host", fresh)).toBe(true);
		expect(verifyBridgeToken(db, "host", old)).toBe(false);
	});

	it("a stored value of another shape never verifies", () => {
		db.insert(setting)
			.values({ key: "claude.bridge.token.host", value: "junk", updatedAt: 1 })
			.run();
		expect(verifyBridgeToken(db, "host", "junk")).toBe(false);
	});
});

describe("the owner's command list", () => {
	it("keeps only valid, unblocked names, at most 50", () => {
		expect(readOwnerCommands(db)).toEqual([]);
		expect(
			writeOwnerCommands(
				db,
				["forecast", "exit", "Bad", "fc:run", "forecast"],
				1,
			),
		).toEqual(["forecast", "fc:run"]);
		expect(readOwnerCommands(db)).toEqual(["forecast", "fc:run"]);
		const many = Array.from({ length: 60 }, (_, i) => `cmd${i}`);
		expect(writeOwnerCommands(db, many, 2)).toHaveLength(50);
		expect(readOwnerCommands(db)).toHaveLength(50);
	});

	it("a stored value that is not a list reads as none", () => {
		db.insert(setting)
			.values({ key: "claude.bridge.commands", value: { a: 1 }, updatedAt: 1 })
			.run();
		expect(readOwnerCommands(db)).toEqual([]);
	});
});
