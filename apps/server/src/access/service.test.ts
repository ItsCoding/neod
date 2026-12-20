import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { PRESET, writePolicy } from "./policy.js";
import { createAccessService } from "./service.js";

const fresh = () => {
	const db = openDb(":memory:");
	runMigrations(db);
	return db;
};

describe("the access service", () => {
	test("the LAN's network comes from the host after a refresh, and a failed read keeps the last one", async () => {
		const db = fresh();
		let answer: string | null | Error = "192.168.1.0/24";
		const service = createAccessService({
			db,
			clock: () => 1,
			addresses: {
				lanCidr: async () => {
					if (answer instanceof Error) throw answer;
					return answer;
				},
			},
		});
		expect(service.classify("192.168.1.5", "main")).toBe("internet");
		await service.refresh();
		expect(service.classify("192.168.1.5", "main")).toBe("lan");
		answer = new Error("no route");
		await service.refresh();
		expect(service.lanCidr()).toBe("192.168.1.0/24");
		expect(service.classify("192.168.1.5", "main")).toBe("lan");
	});

	test("the extra LAN ranges are read once, not for every request: a save reloads them", () => {
		const db = fresh();
		const service = createAccessService({ db, clock: () => 1 });
		const p = structuredClone(PRESET);
		p.extraLan = ["192.168.9.0/24"];
		writePolicy(db, p, "owner", 1);
		expect(service.classify("192.168.9.9", "main")).toBe("internet");
		service.reloadPolicy();
		expect(service.classify("192.168.9.9", "main")).toBe("lan");
		// At start the stored ranges are already known.
		expect(
			createAccessService({ db, clock: () => 1 }).classify(
				"192.168.9.9",
				"main",
			),
		).toBe("lan");
	});

	test("a refusal is audited as access.refused, once a minute per address and reason", () => {
		const db = fresh();
		let now = 1000;
		const service = createAccessService({ db, clock: () => now });
		service.refused("docker change", "100.101.102.103", "owner");
		service.refused("docker change", "100.101.102.103", "owner");
		service.refused("files change", "100.101.102.103", "owner");
		now += 61_000;
		service.refused("docker change", "100.101.102.103", "owner");
		const rows = db.select().from(audit).all();
		expect(rows.map((row) => row.action)).toEqual([
			"access.refused docker change",
			"access.refused files change",
			"access.refused docker change",
		]);
		expect(rows[0]).toMatchObject({ actor: "owner", ip: "100.101.102.103" });
	});
});
