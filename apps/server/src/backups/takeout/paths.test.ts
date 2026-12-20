import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	checkArchive,
	checkSource,
	listFolders,
	locationPath,
	makeFolder,
	overlapRefused,
	TakeoutError,
} from "./paths.js";

let base: string;
let local: string;
let shares: string;
beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-takeout-paths-")));
	local = join(base, "takeout");
	shares = join(base, "mnt");
	mkdirSync(local);
	mkdirSync(shares);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const deps = (mountinfo?: string) => ({
	roots: { local, shares },
	...(mountinfo !== undefined ? { mountinfo: async () => mountinfo } : {}),
});
const mountLine = (path: string, fstype = "nfs4") =>
	`100 1 0:50 / ${path} rw,relatime - ${fstype} nas:/export rw`;
const code = async (p: Promise<unknown>) => {
	try {
		await p;
	} catch (error) {
		if (error instanceof TakeoutError) return error.code;
		throw error;
	}
	return null;
};
const loc = (folder: string, share: string | null = null) => ({
	share,
	folder,
});
const MARKER = ".neo-takeout";
const ID = "0123456789abcdef0123";

describe("the Takeout folder (source)", () => {
	it("is a real folder on this host", async () => {
		mkdirSync(join(local, "t"));
		const check = await checkSource(deps(), loc("t"));
		expect(check.path).toBe(join(local, "t"));
		expect(check.ino).toBeGreaterThan(0);
	});

	it("is not a link, and does not go through one", async () => {
		mkdirSync(join(base, "elsewhere"));
		symlinkSync(join(base, "elsewhere"), join(local, "t"));
		expect(await code(checkSource(deps(), loc("t")))).toBe("source_link");
		mkdirSync(join(local, "real", "deep"), { recursive: true });
		symlinkSync(join(local, "real"), join(local, "via"));
		expect(await code(checkSource(deps(), loc("via/deep")))).toBe(
			"source_link",
		);
	});

	it("is a folder, not a file, and has to be there", async () => {
		writeFileSync(join(local, "f"), "x");
		expect(await code(checkSource(deps(), loc("f")))).toBe("internal");
		expect(await code(checkSource(deps(), loc("gone")))).toBe("internal");
	});

	it("is refused on a share that is not mounted, and on a mount of another file system type", async () => {
		mkdirSync(join(shares, "nas", "t"), { recursive: true });
		expect(await code(checkSource(deps(""), loc("t", "nas")))).toBe(
			"storage_unavailable",
		);
		expect(
			await code(
				checkSource(
					deps(mountLine(join(shares, "nas"), "ext4")),
					loc("t", "nas"),
				),
			),
		).toBe("storage_unavailable");
		const ok = await checkSource(
			deps(mountLine(join(shares, "nas"))),
			loc("t", "nas"),
		);
		expect(ok.path).toBe(join(shares, "nas", "t"));
	});
});

describe("neod's copy (archive)", () => {
	it("an empty folder is accepted, system entries and unused content folders do not count", async () => {
		mkdirSync(join(local, "a"));
		expect((await checkArchive(deps(), loc("a"), null)).path).toBe(
			join(local, "a"),
		);
		mkdirSync(join(local, "a", "lost+found"));
		mkdirSync(join(local, "a", "@eaDir"));
		mkdirSync(join(local, "a", "Library"));
		mkdirSync(join(local, "a", ".neo"));
		await checkArchive(deps(), loc("a"), null);
	});

	it("a folder with something else in it, and no marker, is refused", async () => {
		mkdirSync(join(local, "a"));
		writeFileSync(join(local, "a", "holiday.jpg"), "x");
		expect(await code(checkArchive(deps(), loc("a"), null))).toBe(
			"archive_not_empty",
		);
		rmSync(join(local, "a", "holiday.jpg"));
		mkdirSync(join(local, "a", "Library"));
		writeFileSync(join(local, "a", "Library", "x"), "x");
		expect(await code(checkArchive(deps(), loc("a"), null))).toBe(
			"archive_not_empty",
		);
	});

	it("the marker of the copy that the settings remember is accepted", async () => {
		mkdirSync(join(local, "a"));
		writeFileSync(join(local, "a", MARKER), JSON.stringify({ id: ID }));
		await checkArchive(deps(), loc("a"), ID);
	});

	it("the marker of another copy is refused, also when none is remembered", async () => {
		mkdirSync(join(local, "a"));
		writeFileSync(
			join(local, "a", MARKER),
			JSON.stringify({ id: "f".repeat(20) }),
		);
		expect(await code(checkArchive(deps(), loc("a"), ID))).toBe(
			"archive_other",
		);
		expect(await code(checkArchive(deps(), loc("a"), null))).toBe(
			"archive_other",
		);
		writeFileSync(join(local, "a", MARKER), "not json");
		expect(await code(checkArchive(deps(), loc("a"), ID))).toBe(
			"archive_other",
		);
		writeFileSync(join(local, "a", MARKER), JSON.stringify({ id: "../../x" }));
		expect(await code(checkArchive(deps(), loc("a"), ID))).toBe(
			"archive_other",
		);
	});

	it("a copy that has lost its marker is missing, never started again", async () => {
		mkdirSync(join(local, "a"));
		expect(await code(checkArchive(deps(), loc("a"), ID))).toBe(
			"archive_missing",
		);
	});

	it("a link on the way is refused", async () => {
		mkdirSync(join(base, "elsewhere"));
		symlinkSync(join(base, "elsewhere"), join(local, "a"));
		expect(await code(checkArchive(deps(), loc("a"), null))).toBe(
			"source_link",
		);
	});

	it("neo.service, which sees the disk read-only, does not take EROFS for a refusal", async () => {
		mkdirSync(join(local, "a"));
		const erofs = async () => {
			throw Object.assign(new Error("ro"), { code: "EROFS" });
		};
		expect(
			await code(
				checkArchive(
					{ ...deps(), access: erofs, sandboxed: true },
					loc("a"),
					null,
				),
			),
		).toBeNull();
		expect(
			await code(checkArchive({ ...deps(), access: erofs }, loc("a"), null)),
		).toBe("internal");
	});
});

describe("overlap", () => {
	it("is refused in each direction, also with the iCloud archive, and equal paths", () => {
		expect(overlapRefused(["/srv/takeout/a", "/srv/takeout/a/b"])).toBe(
			"overlap",
		);
		expect(overlapRefused(["/srv/takeout/a/b", "/srv/takeout/a"])).toBe(
			"overlap",
		);
		expect(overlapRefused(["/srv/takeout/a", "/srv/takeout/a"])).toBe(
			"overlap",
		);
		expect(
			overlapRefused(["/srv/takeout/a", "/srv/takeout/b", "/srv/icloud/x/y"]),
		).toBeNull();
		expect(
			overlapRefused(["/mnt/neo/nas/t", "/mnt/neo/nas/c", "/mnt/neo/nas"]),
		).toBe("overlap");
		// a name that only starts the same is not inside
		expect(overlapRefused(["/srv/takeout/a", "/srv/takeout/ab"])).toBeNull();
		expect(overlapRefused([])).toBeNull();
	});
});

describe("folders", () => {
	it("lists the folders below one, plain names only, and makes new ones with a group-readable mode", async () => {
		mkdirSync(join(local, "b"));
		mkdirSync(join(local, "a"));
		mkdirSync(join(local, ".hidden"));
		writeFileSync(join(local, "file"), "x");
		const listed = await listFolders(deps(), null, "");
		expect(listed.folders).toEqual(["a", "b"]);
		expect(listed.disk?.totalBytes).toBeGreaterThan(0);
		const made = await makeFolder(deps(), loc("new/inner"));
		expect(made).toBe(join(local, "new", "inner"));
		expect(locationPath(deps().roots, loc("x/y"))).toBe(join(local, "x", "y"));
	});

	it("never makes a folder through a link, or with a name that is not plain", async () => {
		mkdirSync(join(base, "elsewhere"));
		symlinkSync(join(base, "elsewhere"), join(local, "via"));
		expect(await code(makeFolder(deps(), loc("via/x")))).toBe("internal");
		await expect(makeFolder(deps(), loc("../x"))).rejects.toThrow();
	});
});
