import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { EMPTY_STORAGE_LAYOUT, type FilesHome } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createLocalExecutor } from "./executor.js";
import { createOps } from "./ops.js";
import { sidebarPlaces } from "./places.js";
import type { DiskFence, HelperRequest } from "./protocol.js";
import { FilesService } from "./service.js";

// The data disks in Files: a path on a disk stays on it, what neod keeps there is not reachable, and a disk that is away shows
// nothing. Asked of the service with the real helper behind it (in this process), so each way in is the one the panel takes.

const DISK = "/srv/disks/disk1";
const AWAY = "The disk Travel is not connected";
const fence = (path: string, away: string | null): DiskFence => ({
	path,
	own: [`${path}/neod`, `${path}/.neod-disk`],
	away,
});
const FENCES = [fence(DISK, null), fence("/srv/disks/disk2", AWAY)];

let base = "";
let files: FilesService;
const real = (path: string) => join(base, path);
const put = (path: string, body: string) => {
	mkdirSync(join(real(path), ".."), { recursive: true });
	writeFileSync(real(path), body);
};

beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-files-disks-")));
	put(`${DISK}/photos/summer.txt`, "needle summer");
	put(`${DISK}/neod/apps/blog/secret.txt`, "needle neod");
	put(`${DISK}/neod-old/mine.txt`, "needle mine");
	put(`${DISK}/.neod-disk`, "{}");
	put("/home/user/private.txt", "needle private");
	mkdirSync(real("/srv/disks/disk2"), { recursive: true });
	symlinkSync(real("/home/user"), real(`${DISK}/out`));
	symlinkSync("../../../home/user/private.txt", real(`${DISK}/out.txt`));
	symlinkSync("photos", real(`${DISK}/in`));
	symlinkSync("neod", real(`${DISK}/inner`));
	symlinkSync(real(DISK), real("/home/user/disk"));
	symlinkSync(real("/srv/disks/disk2"), real("/home/user/travel"));
	files = new FilesService({
		user: "user",
		maxUploadBytes: 1024,
		executor: createLocalExecutor({ root: base, user: "user" }),
	});
	files.fenceDisks(() => FENCES);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const refused = (work: Promise<unknown>, why: RegExp | string, what: string) =>
	expect(work, what).rejects.toThrow(why);

describe("a folder of a data disk", () => {
	test("is listed, read and changed like any other", async () => {
		const names = (await files.list(DISK)).entries.map((e) => e.name).sort();
		expect(names).toContain("photos");
		expect(names).toContain("neod");
		expect((await files.read(`${DISK}/in/summer.txt`)).kind).toBe("text");
		await files.create(`${DISK}/photos/new`, "dir");
		await files.rename(`${DISK}/photos/new`, `${DISK}/photos/2026`);
		expect(existsSync(real(`${DISK}/photos/2026`))).toBe(true);
		// to and from the owner's other folders
		await files.copy("/home/user/private.txt", `${DISK}/photos/copy.txt`);
		await files.copy(`${DISK}/photos/summer.txt`, "/home/user/summer.txt");
		expect(readFileSync(real("/home/user/summer.txt"), "utf8")).toMatch(
			/summer/,
		);
		await files.remove(`${DISK}/photos/2026`, true);
	});

	test("a link that leads off the disk is not followed, whatever is asked", async () => {
		const why = /leads off the disk/;
		await refused(files.list(`${DISK}/out`), why, "list");
		await refused(files.read(`${DISK}/out.txt`), why, "read");
		await refused(files.read(`${DISK}/out/private.txt`), why, "read below");
		await refused(files.create(`${DISK}/out/x`, "file"), why, "create");
		await refused(files.remove(`${DISK}/out/private.txt`, false), why, "rm");
		await refused(
			files.rename(`${DISK}/out/private.txt`, `${DISK}/photos/p`),
			why,
			"rename",
		);
		await refused(
			files.copy(`${DISK}/out/private.txt`, "/home/user/again.txt"),
			why,
			"copy",
		);
		await refused(files.tree(`${DISK}/out`, 2, 50), why, "tree");
		// a way out by its dots is no path of the disk, and the listing says nothing of what is behind a link
		const link = (await files.list(DISK)).entries.find((e) => e.name === "out");
		expect(link?.link?.kind).toBe("other");
		expect(readFileSync(real("/home/user/private.txt"), "utf8")).toBe(
			"needle private",
		);
	});
});

describe("what neod keeps on a data disk", () => {
	const OWN = /keeps its own things there/;

	test("is not opened or changed by its name, by a link on the disk or by a link from elsewhere", async () => {
		for (const path of [
			`${DISK}/neod`,
			`${DISK}/inner`,
			"/home/user/disk/neod",
		]) {
			await refused(files.list(path), OWN, `list ${path}`);
			await refused(
				files.read(`${path}/apps/blog/secret.txt`),
				OWN,
				`read ${path}`,
			);
			await refused(files.create(`${path}/x`, "file"), OWN, `create ${path}`);
			await refused(files.tree(path, 3, 50), OWN, `tree ${path}`);
		}
		for (const name of ["neod", ".neod-disk"]) {
			await refused(files.remove(`${DISK}/${name}`, true), OWN, `rm ${name}`);
			await refused(
				files.rename(`${DISK}/${name}`, `${DISK}/mine`),
				OWN,
				`rename ${name}`,
			);
			await refused(
				files.rename(`${DISK}/photos`, `${DISK}/${name}`),
				OWN,
				`rename to ${name}`,
			);
			await refused(
				files.copy(`${DISK}/${name}`, "/home/user/taken"),
				OWN,
				`copy ${name}`,
			);
		}
		expect(existsSync(real(`${DISK}/neod/apps/blog/secret.txt`))).toBe(true);
		// a name that only begins like it is the owner's
		expect((await files.list(`${DISK}/neod-old`)).entries).toHaveLength(1);
	});

	test("is left out of a search, a count and a tree, and stops a copy of the whole disk", async () => {
		const ops = createOps({ root: base, user: "user" });
		const none = (async function* () {})();
		const run = async (request: HelperRequest) =>
			(await ops.run({ ...request, disks: FENCES }, none)).result;
		const found = await run({
			op: "grep",
			path: DISK,
			pattern: "needle",
			literal: true,
			glob: null,
			skip: [],
			maxMatches: 50,
			maxFileBytes: 1024,
		});
		expect(
			(found.matches as { path: string }[]).map((m) => m.path).sort(),
		).toEqual(["neod-old/mine.txt", "photos/summer.txt"]);
		const tree = await run({
			op: "tree",
			path: "/home/user/disk",
			maxDepth: 4,
			maxEntries: 100,
		});
		const paths = (tree.entries as { path: string }[]).map((e) => e.path);
		expect(paths).toContain("neod");
		expect(paths.filter((p) => p.startsWith("neod/"))).toEqual([]);
		expect(
			await run({ op: "count", path: DISK, maxEntries: 100, budgetMs: 5000 }),
		).toMatchObject({ complete: true, folders: 3 });
		await refused(files.copy(DISK, "/home/user/all"), /in this folder/, "copy");
		await refused(files.remove("/srv/disks", true), /in this folder/, "rm");
		await refused(
			files.archivePlan({ dir: "/srv/disks", names: ["disk1"] }),
			/in this folder/,
			"zip of the disk",
		);
		await refused(
			files.archivePlan({ dir: DISK, names: ["neod"] }),
			OWN,
			"zip",
		);
	});
});

describe("a data disk that is away", () => {
	test("lists nothing and takes nothing, also through a link", async () => {
		for (const path of ["/srv/disks/disk2", "/home/user/travel"]) {
			await refused(files.list(path), AWAY, `list ${path}`);
			await refused(files.create(`${path}/x`, "dir"), AWAY, `create ${path}`);
		}
		await refused(files.stat("/srv/disks/disk2"), AWAY, "stat");
		await refused(
			files.copy(`${DISK}/photos`, "/srv/disks/disk2/photos"),
			AWAY,
			"copy",
		);
	});

	test("is noticed by the helper itself when neod does not know it yet", async () => {
		const ops = createOps({
			root: base,
			user: "user",
			diskMounted: async () => false,
		});
		await refused(
			ops.run(
				{ op: "list", path: DISK, disks: FENCES },
				(async function* () {})(),
			),
			"The disk is not connected",
			"list",
		);
	});

	test("has its place in the sidebar, with the reason", async () => {
		const home: FilesHome = {
			home: "/home/user",
			user: "user",
			maxUploadBytes: 1,
			places: [],
		};
		const { places } = await sidebarPlaces(home, {
			layout: EMPTY_STORAGE_LAYOUT,
			shares: null,
			favorites: [
				{
					path: "/srv/disks/disk2/films" as never,
					label: "films",
					folderSize: false,
				} as never,
			],
			disks: [
				{ slot: "disk1", name: "Photos", path: DISK, state: "ready" },
				{
					slot: "disk2",
					name: "Travel",
					path: "/srv/disks/disk2",
					state: "missing",
				},
				{
					slot: "disk3",
					name: "Half",
					path: "/srv/disks/disk3",
					state: "not-finished",
				},
			],
			resolve: async () => [],
			stat: async () => {
				throw new Error("not asked");
			},
		});
		expect(
			places
				.filter((p) => p.group === "disks")
				.map(({ id, label, path, available, reason, as }) => ({
					id,
					label,
					path,
					available,
					reason,
					as,
				})),
		).toEqual([
			{
				id: "disk:disk1",
				label: "Photos",
				path: DISK,
				available: true,
				reason: null,
				as: "login",
			},
			{
				id: "disk:disk2",
				label: "Travel",
				path: "/srv/disks/disk2",
				available: false,
				reason: "Not connected",
				as: "login",
			},
		]);
		expect(places[0]).toMatchObject({
			group: "favorites",
			reason: "Not connected",
		});
	});
});

test("a zip that would unpack into neod's folder is refused before anything is written", async () => {
	mkdirSync(real("/home/user/pack/neod"), { recursive: true });
	writeFileSync(real("/home/user/pack/neod/evil.txt"), "evil");
	const zip = await files.archive({ dir: "/home/user/pack", names: ["neod"] });
	const bytes = await buffer(zip.body);
	zip.done();
	writeFileSync(real(`${DISK}/pack.zip`), bytes);
	await refused(
		files.extract({
			path: `${DISK}/pack.zip`,
			target: "here",
			onConflict: "replace",
			removeZip: false,
		}),
		/keeps its own things in on this disk/,
		"extract",
	);
	expect(existsSync(real(`${DISK}/neod/evil.txt`))).toBe(false);
	await files.extract({
		path: `${DISK}/pack.zip`,
		target: "folder",
		onConflict: "ask",
		removeZip: false,
	});
	expect(readFileSync(real(`${DISK}/pack/neod/evil.txt`), "utf8")).toBe("evil");
});
