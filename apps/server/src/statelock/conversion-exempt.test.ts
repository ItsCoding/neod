import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { backupStack, stack } from "../db/schema.js";
import { type CliDeps, EXIT_FAILED, EXIT_OK, runCli } from "./cli.js";
import {
	type ConversionExemptDeps,
	conversionExempt,
	parseVolumeLines,
	realConversionExemptDeps,
} from "./conversion-exempt.js";

// `neo-unlock conversion-exempt` (review 11, I2): the stacks with nothing to back up by neo's own rule (backups/docker/eligibility.ts), read on the
// running host in phase 1 of the conversion, and every Docker volume. install/tools/state-lock/common.sh reads its lines.

const off = (volumes: { name: string; enabled: boolean }[] = []) => ({
	stack: "web",
	volumes: volumes.map((v) => ({ ...v, nfs: false })),
	projectDir: false,
	stopDuringBackup: false,
});

const deps = (
	stacks: { name: string; config: unknown }[],
	volumes: { name: string; stack: string | null; nfs: boolean }[],
): ConversionExemptDeps => ({
	stacks: async () => stacks,
	volumes: async () => volumes,
});

describe("conversionExempt follows the backup service's rule", () => {
	test("every volume named and switched off, the project folder off: nothing to back up", async () => {
		const r = await conversionExempt(
			deps(
				[{ name: "web", config: off([{ name: "web_data", enabled: false }]) }],
				[{ name: "web_data", stack: "web", nfs: false }],
			),
		);
		expect(r).toEqual({ ok: true, stacks: ["web"], volumes: ["web_data"] });
	});

	test.each<[string, unknown, { name: string; nfs: boolean }[]]>([
		[
			"a volume the settings do not name (added by a compose edit) is backed up",
			off([{ name: "web_data", enabled: false }]),
			[
				{ name: "web_data", nfs: false },
				{ name: "web_newdb", nfs: false },
			],
		],
		[
			"settings with volumes: [] leave every live volume on",
			off([]),
			[{ name: "web_data", nfs: false }],
		],
		[
			"settings that do not parse mean all defaults",
			{ stack: "web", projectDir: false },
			[{ name: "web_data", nfs: false }],
		],
		[
			"no settings at all mean all defaults (the project folder too)",
			undefined,
			[],
		],
		["the project folder switched on", { ...off(), projectDir: true }, []],
		[
			"only a database dump switched on",
			{
				...off([{ name: "web_data", enabled: false }]),
				dumps: [{ service: "db", engine: "postgres", enabled: true }],
			},
			[{ name: "web_data", nfs: false }],
		],
		[
			"only a bind folder switched on",
			{
				...off([{ name: "web_data", enabled: false }]),
				bindMounts: [{ source: "/srv/media", enabled: true }],
			},
			[{ name: "web_data", nfs: false }],
		],
		[
			"a dump switched on in stored data that is not a list",
			{ ...off(), dumps: { service: "db", enabled: true } },
			[],
		],
	])("not exempt: %s", async (_name, config, live) => {
		const r = await conversionExempt(
			deps(
				[{ name: "web", config }],
				live.map((v) => ({ ...v, stack: "web" })),
			),
		);
		expect(r.ok && r.stacks).toEqual([]);
	});

	test("dumps and bind folders that are switched off, or odd stored values for them, do not count", async () => {
		for (const extras of [
			{
				dumps: [{ service: "db", engine: "postgres", enabled: false }],
				bindMounts: [{ source: "/srv/media", enabled: false }],
			},
			{ dumps: null, bindMounts: [null, "x"] },
		]) {
			const r = await conversionExempt(
				deps([{ name: "web", config: { ...off(), ...extras } }], []),
			);
			expect(r.ok && r.stacks).toEqual(["web"]);
		}
	});

	test("a volume on a NAS share is never backed up, whatever the settings say: a stack with only that is exempt", async () => {
		const r = await conversionExempt(
			deps(
				[{ name: "web", config: off([]) }],
				[{ name: "web_media", stack: "web", nfs: true }],
			),
		);
		expect(r.ok && r.stacks).toEqual(["web"]);
	});

	test("another stack's volumes do not count; every volume of the host is listed", async () => {
		const r = await conversionExempt(
			deps(
				[
					{ name: "web", config: off([]) },
					{ name: "db", config: off([]) },
				],
				[
					{ name: "db_pg", stack: "db", nfs: false },
					{ name: "loose", stack: null, nfs: false },
				],
			),
		);
		expect(r).toEqual({
			ok: true,
			stacks: ["web"],
			volumes: ["db_pg", "loose"],
		});
	});

	test("an unnamed volume of a stack's container counts, unless its place is switched off", async () => {
		const unnamed = {
			name: "a".repeat(64),
			stack: null,
			nfs: false,
			users: [{ stack: "web", service: "web", path: "/data" }],
		};
		const answer = async (config: unknown) => {
			const r = await conversionExempt(
				deps([{ name: "web", config }], [unnamed]),
			);
			return r.ok && r.stacks;
		};
		expect(await answer(off([]))).toEqual([]);
		expect(
			await answer({
				...off([]),
				unnamed: [
					{ service: "web", path: "/data", enabled: false, name: "old" },
				],
			}),
		).toEqual(["web"]);
	});

	test("an unreadable database or Docker is a failure, never an empty answer", async () => {
		expect(
			await conversionExempt({
				stacks: async () => null,
				volumes: async () => [],
			}),
		).toMatchObject({ ok: false });
		expect(
			await conversionExempt({
				stacks: async () => [],
				volumes: async () => null,
			}),
		).toMatchObject({ ok: false });
	});
});

function cli(exempt: ConversionExemptDeps | undefined) {
	const out: string[] = [];
	const err: string[] = [];
	const d = {
		isRoot: () => true,
		stdinIsTty: false,
		readSecretTty: async () => "",
		readStdin: async () => "",
		send: async () => ({ result: "error" }) as never,
		env: {},
		ttyName: null,
		out: (l: string) => out.push(l),
		err: (l: string) => err.push(l),
		deviceOpen: async () => false,
		unitState: async () => "inactive",
		sleep: async () => {},
		now: () => 0,
		...(exempt ? { conversionExempt: exempt } : {}),
	} as CliDeps;
	return { d, out, err };
}

describe("neo-unlock conversion-exempt", () => {
	test("prints `stack` lines, then `volume` lines", async () => {
		const c = cli(
			deps(
				[{ name: "web", config: off([{ name: "web_data", enabled: false }]) }],
				[
					{ name: "web_data", stack: "web", nfs: false },
					{ name: "app_x", stack: "app", nfs: false },
				],
			),
		);
		expect(await runCli(["conversion-exempt"], c.d)).toBe(EXIT_OK);
		expect(c.out).toEqual(["stack web", "volume app_x", "volume web_data"]);
	});

	test("fails with a message when it cannot read", async () => {
		const c = cli({ stacks: async () => null, volumes: async () => [] });
		expect(await runCli(["conversion-exempt"], c.d)).toBe(EXIT_FAILED);
		expect(c.out).toEqual([]);
		expect(c.err.join(" ")).toContain("stacks could not be read");
		const none = cli(undefined);
		expect(await runCli(["conversion-exempt"], none.d)).toBe(EXIT_FAILED);
	});
});

describe("the real reading: neod's database and `docker volume ls`", () => {
	let dir = "";
	afterEach(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
		dir = "";
	});

	test("the labels of docker volume ls and the stored settings give neod's answer", async () => {
		dir = mkdtempSync(join(tmpdir(), "neo-exempt-"));
		expect(
			parseVolumeLines("web_data\tweb\t\nweb_media\tweb\tnas\nloose\t\t\n\n"),
		).toEqual([
			{ name: "web_data", stack: "web", nfs: false },
			{ name: "web_media", stack: "web", nfs: true },
			{ name: "loose", stack: null, nfs: false },
		]);
		const path = join(dir, "neo.db");
		const db = openDb(path);
		runMigrations(db);
		const row = (id: string, name: string) => ({
			id,
			name,
			sourceKind: "inline" as const,
			source: { kind: "inline" },
			tags: [],
			autoDeploy: {},
			restartPolicy: "unless-stopped",
			hooks: {},
			limits: {},
			createdAt: 1,
			updatedAt: 1,
		});
		db.insert(stack)
			.values([
				row("s1", "web"),
				row("s2", "app"),
				row("s3", "plain"),
				// on a second computer, with no volume here: it must not show up as "nothing to back up" (review I2)
				{ ...row("s4", "shelf"), box: "box-2" },
			])
			.run();
		db.insert(backupStack)
			.values([
				{
					stackId: "s1",
					config: off([{ name: "web_data", enabled: false }]),
					updatedAt: 1,
				},
				// app's settings name none of its volumes: app_db is still backed up
				{ stackId: "s2", config: { ...off(), stack: "app" }, updatedAt: 1 },
				{ stackId: "s4", config: { ...off(), stack: "shelf" }, updatedAt: 1 },
			])
			.run();
		db.$client.close();
		const docker = join(dir, "docker");
		const unnamed = "b".repeat(64);
		// `plain` has its project folder on; `web` has an unnamed volume only by what its container mounts
		writeFileSync(
			docker,
			[
				"#!/bin/sh",
				'case "$1" in',
				`volume) printf 'web_data\\tweb\\t\\nweb_media\\tweb\\tnas\\napp_db\\tapp\\t\\n${unnamed}\\t\\t\\n' ;;`,
				"ps) printf 'c1\\n' ;;",
				`inspect) printf 'web\\tweb\\t\\t${unnamed}\\t/data\\n' ;;`,
				"esac",
				"",
			].join("\n"),
		);
		chmodSync(docker, 0o755);
		const r = await conversionExempt(
			realConversionExemptDeps({ dbPath: path, docker }),
		);
		expect(r).toEqual({
			ok: true,
			stacks: [],
			volumes: ["app_db", unnamed, "web_data", "web_media"],
		});
		// Docker that cannot be asked
		const broken = await conversionExempt(
			realConversionExemptDeps({ dbPath: path, docker: join(dir, "nope") }),
		);
		expect(broken.ok).toBe(false);
	});
});
