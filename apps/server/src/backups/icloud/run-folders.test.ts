import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMPTY_STORAGE_LAYOUT, type ICloudAccountConfig } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ICloudError } from "./paths.js";
import { groupId, planRun, type RunFolderDeps } from "./run-folders.js";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-run-folders-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("groupId", () => {
	it("reads the id of a group from the group file, and nothing for one that is not there", async () => {
		const file = join(dir, "group");
		writeFileSync(file, "root:x:0:\nneo-stacks:x:991:neo,user\nneo:x:990:\n");
		expect(await groupId("neo-stacks", file)).toBe(991);
		expect(await groupId("nobody", file)).toBeNull();
		expect(await groupId("neo-stacks", join(dir, "missing"))).toBeNull();
		writeFileSync(file, "neo-stacks:x:abc:\n");
		expect(await groupId("neo-stacks", file)).toBeNull();
	});
});

const content = {
	photos: true,
	sharedLibrary: false,
	hidden: false,
	sharedAlbums: false,
	edited: false,
	drive: false,
	driveFolders: [],
};
const settings = (over: Partial<ICloudAccountConfig>): ICloudAccountConfig => ({
	email: "me@example.com",
	drive: null,
	photos: null,
	legacy: null,
	content,
	immich: null,
	...over,
});
const deps = (login: { uid: number; gid: number }, stacks: number | null) =>
	({
		paths: {
			roots: { local: join(dir, "local"), shares: join(dir, "mnt") },
			home: {
				targets: {
					home: async () => ({ path: "/home/user", ...login }),
					check: async () => ({ exists: true, dev: "1", freeBytes: 1 }),
					prepare: async () => ({
						path: "/home/user/x",
						dev: "1",
						freeBytes: 1,
					}),
				},
				files: {
					list: async () => ({ path: "", entries: [], truncated: false }),
					statfs: async () => ({
						freeBytes: 2 ** 40,
						totalBytes: 2 ** 41,
						dev: "7",
					}),
				},
			},
			systemPaths: [],
		},
		layout: () => EMPTY_STORAGE_LAYOUT,
		neoUser: "990:990",
		stacksGid: async () => stacks,
	}) as unknown as RunFolderDeps;
const account = { initialised: () => false };
const home = { place: "home", share: null, folder: "iCloud Drive" } as const;

describe("planRun", () => {
	it("tells a run of the legacy folder what it always was told: a path and a root, and no account of its own", async () => {
		const plan = await planRun(
			deps({ uid: 1000, gid: 1000 }, 991),
			settings({ legacy: { share: "nas", folder: "me" } }),
			account,
		);
		expect(plan).toEqual({
			params: {
				path: join(dir, "mnt", "nas", "me"),
				root: join(dir, "mnt", "nas"),
			},
			paths: [join(dir, "mnt", "nas", "me")],
		});
	});

	it("makes a folder in the home folder the login user's: its account and the group neo-stacks, and no writable root", async () => {
		const plan = await planRun(
			deps({ uid: 1000, gid: 1001 }, 991),
			settings({
				drive: home,
				content: { ...content, drive: true, photos: false },
			}),
			account,
		);
		expect(plan.params).toMatchObject({
			drive: { path: "/home/user/iCloud Drive", root: null },
			user: "1000:1001",
			groupAdd: [991],
		});
		expect(plan.params.path).toBeUndefined();
	});

	it("never runs as root or without the group neo-stacks", async () => {
		for (const d of [
			deps({ uid: 0, gid: 0 }, 991),
			deps({ uid: 1000, gid: 1000 }, null),
			deps({ uid: 1000, gid: 1000 }, 0),
		])
			await expect(
				planRun(
					d,
					settings({ drive: home, content: { ...content, drive: true } }),
					account,
				),
			).rejects.toBeInstanceOf(ICloudError);
	});
});
