import type { ItemConfig, RestorePointView } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { item } from "../test-fixtures";
import { copyText, whatOptions, whatWords } from "./model";

// What a restore of a server's compose project can choose: "The project folder" only when the backup holds one.

const project = item({ kind: "server-project", name: "myapp" });
const config = (enabled: boolean): ItemConfig => ({
	kind: "server-project",
	project: "g5b2n8zq1x4m7v3c9j6k0rfh",
	volumes: [{ name: "g5b2n8zq1x4m7v3c9j6k0rfh_data", enabled: true }],
	bindMounts: [],
	projectDir: {
		path: "/data/coolify/applications/g5b2n8zq1x4m7v3c9j6k0rfh",
		enabled,
	},
	stopDuringBackup: false,
	commands: {},
	dumps: [],
});
const point = (projectDir?: false): RestorePointView => ({
	pointId: "p1",
	at: 1,
	bytes: null,
	consistency: null,
	verifiedAt: null,
	snapshotId: "a".repeat(64),
	folder: null,
	...(projectDir === undefined ? {} : { projectDir }),
});
const ids = (c: ItemConfig, p?: RestorePointView) =>
	whatOptions(project, c, [], p).map((o) => o.id);

describe("the project folder of a server project", () => {
	it("is offered when it is switched on, whatever an older backup says", () => {
		expect(ids(config(true))).toContain("project-dir");
		expect(ids(config(true), point())).toContain("project-dir");
		expect(whatOptions(project, config(true), [], point())[0]?.desc).toContain(
			"the project folder",
		);
	});

	it("is not offered when it is switched off", () => {
		expect(ids(config(false), point())).not.toContain("project-dir");
	});

	it("is not offered for a backup that holds none, even when it is switched on now", () => {
		// Coolify's deployment folder was gone when this backup ran
		const options = whatOptions(project, config(true), [], point(false));
		expect(options.map((o) => o.id)).toEqual([
			"whole",
			"volume:g5b2n8zq1x4m7v3c9j6k0rfh_data",
		]);
		expect(options[0]?.desc).not.toContain("project folder");
	});
});

describe("an unnamed volume of a server project", () => {
	const name = "a1".repeat(32);
	const c: ItemConfig = {
		...(config(true) as Extract<ItemConfig, { kind: "server-project" }>),
		volumes: [
			{ name, enabled: true, mounts: [{ service: "web", path: "/data" }] },
		],
	};

	it("is offered and named by what it is, not by its long name", () => {
		const option = whatOptions(project, c).find(
			(o) => o.id === `volume:${name}`,
		);
		expect(option?.title).toBe("Unnamed volume of web, /data");
		expect(whatWords(project, { kind: "volume", name }, c)).toBe(
			"Unnamed volume of web, /data",
		);
	});
});

describe("a copy of a server project", () => {
	it("says whose the files are that stay on this host", () => {
		expect(copyText(project, { kind: "whole" })).toContain(
			"the files there belong to neod",
		);
	});
});
