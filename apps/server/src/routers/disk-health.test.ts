import { createMockHelper } from "@neo/host";
import {
	DriveHealthList,
	DriveHealthView,
	type DriveReading,
	DriveValues,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { emptyReading } from "../disk/health/smart-json.js";
import { createDriveHealth } from "../disk/health/wire.js";
import { appRouter } from "./index.js";

// disk.health through the router, with the mock helper's drives and a scripted `drive.health` (the mock helper has none yet).

let db: Db;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
});
afterEach(() => db.$client.close());

const reading: DriveReading = {
	...emptyReading(1, "ok"),
	rotational: false,
	passed: true,
	written: { bytes: 2e12, raw: null },
	values: [{ name: "Power cycles", value: "3" }],
};

function make() {
	const mock = createMockHelper({ usbStick: false });
	const asked: unknown[] = [];
	const driveHealth = createDriveHealth({
		db,
		local: {
			call: (async (op: string, args: never) => {
				if (op !== "drive.health") return mock.call(op as never, args);
				asked.push(args);
				return reading;
			}) as never,
		},
		clock: () => 1000,
		serverName: () => "neo-host",
		onError: (what, error) => {
			throw new Error(`${what}: ${String(error)}`);
		},
	});
	const ctx = {
		session: { id: "s1", ownerId: "owner-1" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: { driveHealth },
		deps: {
			db,
			host: {},
			clock: () => 1000,
			auth: { isActive: () => true },
			config: { features: [] },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	} as unknown as Context;
	return {
		driveHealth,
		ctx,
		asked,
		api: appRouter.createCaller(ctx).disk.health,
	};
}

describe("disk.health", () => {
	test("needs a session", async () => {
		const { ctx } = make();
		const api = appRouter.createCaller({
			...ctx,
			session: null,
		} as unknown as Context).disk.health;
		const key = { box: "local" as const, key: "0123456789abcdef" };
		for (const call of [
			api.list(),
			api.values(key),
			api.check(key),
			api.setRating({ ...key, ratingTb: 5 }),
		])
			await expect(call).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	test("lists, shows the values, checks, and a rating writes an audit row", async () => {
		const { driveHealth, api, asked } = make();
		await driveHealth.refresh("local", "all");
		const list = DriveHealthList.parse(await api.list());
		expect(list.drives.map((d) => d.device)).toEqual(["nvme0n1", "sda", "sdb"]);
		const [first] = list.drives;
		const at = { box: "local" as const, key: first?.key ?? "" };
		expect(DriveValues.parse(await api.values(at))).toEqual({
			at: 1000,
			values: [{ name: "Power cycles", value: "3" }],
		});
		const before = asked.length;
		expect(DriveHealthView.parse(await api.check(at)).key).toBe(at.key);
		expect(asked).toHaveLength(before + 1);
		expect(
			DriveHealthView.parse(await api.setRating({ ...at, ratingTb: 300 }))
				.ratingTb,
		).toBe(300);
		expect(db.select().from(audit).all()).toMatchObject([
			{ action: "disk.health.rating", target: `local/${at.key}` },
		]);
	});

	test("a drive is named by box and key only, and an unknown one is not found", async () => {
		const { api, asked } = make();
		await expect(
			api.check({ box: "local", key: "0123456789abcdef" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			api.check({ box: "local", key: "/dev/sda" } as never),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(asked).toEqual([]);
	});
});
