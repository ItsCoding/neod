import { StackBackupConfig } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { backupStack } from "../../db/schema.js";
import { nothingToBackUp, stackBackupVolumes } from "./eligibility.js";
import { type DockerBackupRig, dockerBackupRig } from "./test-support.js";

// The rule of eligibility.ts is the one the backup service applies (review 11, I2): `nothingToBackUp` is what the conversion
// (`neo-unlock conversion-exempt`) counts as "nothing to back up", and for every fixture here the service agrees: it refuses the backup
// exactly when the rule says so.

const TWO_VOLUMES =
	"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - data:/data\n      - db:/db\nvolumes:\n  data: {}\n  db: {}\n";

let rig: DockerBackupRig;
beforeEach(async () => {
	rig = await dockerBackupRig();
});
afterEach(async () => {
	await rig.close();
});

describe("stackBackupVolumes", () => {
	test("NAS volumes are off, volumes the settings do not name are on, named ones as stored", () => {
		expect(
			stackBackupVolumes(
				{
					stack: "app" as never,
					volumes: [{ name: "a", enabled: false, nfs: false }],
					projectDir: true,
					stopDuringBackup: false,
				},
				[
					{ name: "a", nfs: false },
					{ name: "b", nfs: false },
					{ name: "c", nfs: true },
				],
			),
		).toEqual([
			{ name: "a", enabled: false, nfs: false },
			{ name: "b", enabled: true, nfs: false },
			{ name: "c", enabled: false, nfs: true },
		]);
	});
});

describe("the conversion's rule and the backup service agree", () => {
	const store = (config: unknown) => {
		const id = rig.h.service.store.byName("app")?.id as string;
		rig.h.db.delete(backupStack).where(eq(backupStack.stackId, id)).run();
		rig.h.db
			.insert(backupStack)
			.values({ stackId: id, config, updatedAt: 1 })
			.run();
	};
	const settings = (
		volumes: { name: string; enabled: boolean }[],
		projectDir: boolean,
	) => ({
		stack: "app",
		volumes: volumes.map((v) => ({ ...v, nfs: false })),
		projectDir,
		stopDuringBackup: false,
	});

	test.each<[string, unknown, boolean]>([
		[
			"every volume named and off, the project folder off",
			settings(
				[
					{ name: "app_data", enabled: false },
					{ name: "app_db", enabled: false },
				],
				false,
			),
			true,
		],
		[
			"one volume not named (a compose edit added it)",
			settings([{ name: "app_data", enabled: false }], false),
			false,
		],
		["no volume named (volumes: [])", settings([], false), false],
		[
			"the project folder on",
			settings(
				[
					{ name: "app_data", enabled: false },
					{ name: "app_db", enabled: false },
				],
				true,
			),
			false,
		],
		[
			"settings that do not parse (all defaults)",
			{ stack: "app", projectDir: false },
			false,
		],
	])("%s", async (_name, config, exempt) => {
		await rig.setUp();
		await rig.deploy("app", TWO_VOLUMES);
		store(config);
		const live = (await rig.volumes.list())
			.filter((v) => v.stack === "app")
			.map((v) => ({ name: v.name, nfs: v.nfs !== null }));
		expect(live.map((v) => v.name).sort()).toEqual(["app_data", "app_db"]);
		const parsed = StackBackupConfig.safeParse(config);
		expect(nothingToBackUp(parsed.success ? parsed.data : null, live)).toBe(
			exempt,
		);
		if (exempt) {
			await expect(rig.service.runNow("app")).rejects.toThrow(
				/nothing to back up/,
			);
		} else {
			const { jobId } = await rig.service.runNow("app");
			await rig.done(jobId);
		}
	});
});
