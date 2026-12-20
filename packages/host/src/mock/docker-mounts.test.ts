import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { ComposeProject } from "../ports.js";
import { createMockDocker } from "./docker.js";

// The mock host's containers list their binds and named volumes like `docker inspect` does, so the Disk app can say who uses
// a folder on the click dummy and in the e2e specs.

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function project(name: string, compose: string): ComposeProject {
	const directory = mkdtempSync(join(tmpdir(), "neo-t-mounts-"));
	dirs.push(directory);
	writeFileSync(join(directory, "compose.yaml"), compose);
	return {
		name,
		directory,
		files: [join(directory, "compose.yaml")],
		envFiles: [],
	};
}

describe("mock container mounts", () => {
	test("the seeded jellyfin container mounts its config folder and a named volume", async () => {
		const docker = createMockDocker();
		const jellyfin = (await docker.containers({ all: true })).find(
			(c) => c.project === "jellyfin" && c.service === "jellyfin",
		);
		expect(jellyfin?.mounts).toEqual([
			{
				type: "bind",
				source: "/srv/stacks/jellyfin/config",
				target: "/config",
				rw: true,
				volume: null,
			},
			{
				type: "volume",
				source: "/var/lib/docker/volumes/jellyfin_cache/_data",
				target: "/cache",
				rw: true,
				volume: "jellyfin_cache",
			},
		]);
	});

	test("a container made by compose up lists the binds and named volumes of its service", async () => {
		const docker = createMockDocker();
		const p = project(
			"jd",
			[
				"services:",
				"  app:",
				"    image: jellyfin/jellyfin:10.10.3",
				"    volumes:",
				"      - /srv/gluetun/downloads:/output",
				"      - ./config:/config:ro",
				"      - cache:/cache",
				"volumes:",
				"  cache: {}",
				"",
			].join("\n"),
		);
		await docker.compose.up(p, {
			onLine: () => {},
			pull: "missing",
			signal: new AbortController().signal,
		} as never);
		const app = (await docker.containers({ all: true })).find(
			(c) => c.project === "jd",
		);
		expect(app?.mounts).toEqual([
			{
				type: "bind",
				source: "/srv/gluetun/downloads",
				target: "/output",
				rw: true,
				volume: null,
			},
			{
				type: "bind",
				source: join(p.directory, "config"),
				target: "/config",
				rw: false,
				volume: null,
			},
			{
				type: "volume",
				source: "/var/lib/docker/volumes/jd_cache/_data",
				target: "/cache",
				rw: true,
				volume: "jd_cache",
			},
		]);
	});

	test("a container without volumes has an empty list", async () => {
		const docker = createMockDocker();
		const vaapi = (await docker.containers({ all: true })).find(
			(c) => c.service === "vaapi-helper",
		);
		expect(vaapi?.mounts).toEqual([]);
	});
});
