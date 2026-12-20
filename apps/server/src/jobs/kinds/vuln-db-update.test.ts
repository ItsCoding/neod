import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, execFileResult } from "@neo/host";
import type { JobView } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { type FakeTrivy, makeFakeTrivy } from "../../vulns/test-support.js";
import { createTrivy } from "../../vulns/trivy.js";
import { JobService } from "../service.js";
import {
	createVulnDbUpdateJob,
	VulnDbUpdateParams,
	vulnDbUpdateJob,
} from "./vuln-db-update.js";

const DB_DATE = Date.parse("2026-11-22T01:10:45Z");

let dir: string;
let fake: FakeTrivy;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-db-update-"));
	fake = makeFakeTrivy(join(dir, "bin"));
	fake.setVersion(DB_DATE);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function update(bin = fake.bin) {
	const db = openDb(":memory:");
	runMigrations(db);
	const service = new JobService({
		db,
		root: join(dir, "jobs"),
		clock: () => 1,
		mode: "in-process",
		host: createHost({ NEO_HOST: "mock" }),
	});
	let updated = 0;
	service.register(
		createVulnDbUpdateJob(() => ({
			trivy: createTrivy({ exec: execFileResult, bin, cacheDir: dir }),
			onUpdated: () => {
				updated += 1;
			},
		})) as never,
	);
	const started = await service.start("vuln.db.update", {});
	await service.ended(started.id);
	return {
		view: service.get(started.id) as JobView,
		log: service.logLines(started.id, 0, 100, true).lines,
		updated,
	};
}

describe("the database update job", () => {
	test("downloads both databases, says how old the result is, and tells the service", async () => {
		const r = await update();
		expect(r.view.state).toBe("succeeded");
		expect(r.view.result).toEqual({ dbDate: DB_DATE });
		expect(fake.calls()).toEqual([
			"image --download-db-only",
			"image --download-java-db-only",
		]);
		expect(r.log.at(-1)).toBe("Done: the database is from 2026-11-22");
		expect(r.updated).toBe(1);
	});

	test("a missing scanner binary fails with the installer hint", async () => {
		const r = await update(join(dir, "nope"));
		expect(r.view.state).toBe("failed");
		expect(r.view.message).toBe("Scanner not installed; run the installer");
		expect(r.updated).toBe(0);
	});

	test("takes no parameters and runs inside the server", () => {
		expect(vulnDbUpdateJob.inProcess).toBe(true);
		expect(VulnDbUpdateParams.safeParse({}).success).toBe(true);
		expect(
			VulnDbUpdateParams.safeParse({ url: "https://evil.example" }).success,
		).toBe(false);
	});
});
