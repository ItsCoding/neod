import { describe, expect, it } from "vitest";
import { createMockDocker } from "../mock/docker.js";
import {
	parseVolumeHeader,
	parseVolumeListing,
	VOLUME_READ_SCRIPT,
	type VolumeReadSpec,
	volumePathProblem,
	volumeReadArgs,
} from "./volume-read.js";

const IMAGE = `restic/restic@sha256:${"a".repeat(64)}`;
const spec = (over: Partial<VolumeReadSpec> = {}): VolumeReadSpec => ({
	image: IMAGE,
	volume: "myapp_data",
	op: "list",
	path: "/",
	maxEntries: 2000,
	...over,
});

describe("the docker argv of a volume read", () => {
	it("is exactly this, with the volume read-only, no network, no capability but DAC_READ_SEARCH, and nothing taken from the data", () => {
		expect(volumeReadArgs(spec({ path: "/a b/c" }), "neo-volread-1")).toEqual([
			"run",
			"--rm",
			"--name",
			"neo-volread-1",
			"--pull",
			"never",
			"--network",
			"none",
			"--read-only",
			"--cap-drop",
			"ALL",
			"--cap-add",
			"DAC_READ_SEARCH",
			"--security-opt",
			"no-new-privileges",
			"--pids-limit",
			"128",
			"--memory",
			"256m",
			"--log-driver",
			"none",
			"--label",
			"dev.neo.volume-browser=1",
			"--user",
			"0:0",
			"--mount",
			"type=volume,source=myapp_data,target=/v,readonly,volume-nocopy",
			"--entrypoint",
			"sh",
			IMAGE,
			"-c",
			VOLUME_READ_SCRIPT,
			"sh",
			"list",
			"/v/a b/c",
			"2000",
		]);
	});

	it("puts the top of the volume at /v, and the path and op only into their own arguments", () => {
		const args = volumeReadArgs(spec({ op: "read", path: "/x" }), "n");
		expect(args.slice(-3)).toEqual(["read", "/v/x", "2000"]);
		expect(volumeReadArgs(spec(), "n").slice(-3)).toEqual([
			"list",
			"/v",
			"2000",
		]);
		// the script is one fixed string: no value of the spec is in it
		expect(VOLUME_READ_SCRIPT).not.toContain("myapp_data");
		expect(VOLUME_READ_SCRIPT).not.toContain(IMAGE);
	});

	it("gives a range two more arguments, both whole numbers, and refuses anything else", () => {
		const args = volumeReadArgs(
			spec({ op: "range", path: "/x", offset: 8_589_934_592, length: 1 }),
			"n",
		);
		expect(args.slice(-5)).toEqual([
			"range",
			"/v/x",
			"2000",
			"8589934592",
			"1",
		]);
		for (const bad of [
			{},
			{ offset: 0 },
			{ length: 1 },
			{ offset: -1, length: 1 },
			{ offset: 0, length: 1.5 },
			{ offset: Number.NaN, length: 1 },
			{ offset: "0; rm -rf /v" as unknown as number, length: 1 },
		])
			expect(() =>
				volumeReadArgs(spec({ op: "range", path: "/x", ...bad }), "n"),
			).toThrow();
	});

	it("refuses a volume name that could add a mount option or a flag, and a bad image, path or limit", () => {
		for (const volume of [
			"a,target=/etc",
			"a,readonly=false",
			"-v",
			"a b",
			"a\nb",
			"",
			"a=b",
			"a".repeat(129),
		])
			expect(() => volumeReadArgs(spec({ volume }), "n"), volume).toThrow();
		for (const image of ["", "-x", "a b", "repo:tag --privileged"])
			expect(() => volumeReadArgs(spec({ image }), "n"), image).toThrow();
		for (const path of [
			"",
			"a",
			"/a/",
			"/a//b",
			"/a/../b",
			"/./a",
			"/a\nb",
			"/a\0b",
		])
			expect(() => volumeReadArgs(spec({ path }), "n"), path).toThrow();
		for (const maxEntries of [0, -1, 1.5, 100_001, Number.NaN])
			expect(() => volumeReadArgs(spec({ maxEntries }), "n")).toThrow();
		expect(() => volumeReadArgs(spec(), "bad name")).toThrow();
	});

	it("gives the container a name the driver can remove, and never mounts a bind, the Engine socket or the host's files", () => {
		// the script is a fixed string of its own (it has `od -v` in it): look at the other arguments
		const text = volumeReadArgs(spec(), "n")
			.filter((arg) => arg !== VOLUME_READ_SCRIPT)
			.join(" ");
		expect(text).not.toMatch(
			/docker\.sock|type=bind|--privileged|--volume|-v /,
		);
	});
});

describe("volumePathProblem", () => {
	it("accepts the top and normal paths with spaces and unicode", () => {
		for (const path of [
			"/",
			"/a",
			"/a b/ü/日本",
			"/.hidden",
			"/a..b",
			"/...",
			"/a./b",
		])
			expect(volumePathProblem(path), path).toBeNull();
	});
	it("refuses what is not absolute and normal", () => {
		for (const path of [
			"",
			"x",
			"/x/",
			"//x",
			"/x//y",
			"/..",
			"/x/..",
			"/./x",
			"/x\u0001",
			"/x\u007f",
		])
			expect(volumePathProblem(path), path).not.toBeNull();
		expect(volumePathProblem(`/${"a".repeat(4096)}`)).not.toBeNull();
	});
});

describe("the first line of the script", () => {
	it("is a listing, a file with its size, or one of the known refusals; anything else is not a header", () => {
		expect(parseVolumeHeader("NEOVOL1 LIST")).toEqual({ kind: "list" });
		expect(parseVolumeHeader("NEOVOL1 FILE 12 1700000000 -1 42")).toEqual({
			kind: "file",
			size: 12,
			version: "1700000000.-1.42",
		});
		expect(parseVolumeHeader("NEOVOL1 ERR LINK")).toEqual({
			kind: "error",
			code: "LINK",
		});
		for (const line of [
			"",
			"NEOVOL1",
			"NEOVOL1 FILE",
			"NEOVOL1 FILE -1",
			"NEOVOL1 FILE 1x",
			"NEOVOL1 FILE 99999999999999999",
			// a size alone says nothing about which version of the file it is
			"NEOVOL1 FILE 12",
			"NEOVOL1 FILE -1 1 1 1",
			"NEOVOL1 FILE 12 1 1 x",
			"NEOVOL1 FILE 12 1 1 1 1",
			"NEOVOL1 FILE 99999999999999999 1 1 1",
			"NEOVOL1 ERR WHATEVER",
			"NEOVOL2 LIST",
			"NEOVOL1 LIST extra",
			"sh: realpath: not found",
		])
			expect(parseVolumeHeader(line), line).toBeNull();
	});
});

const hex = (text: string) => Buffer.from(text, "utf8").toString("hex");

describe("parsing a listing", () => {
	it("reads types, sizes and times, and hex names (a name with a line break, a quote or a leading dash is just a name)", () => {
		const listing = parseVolumeListing([
			`E 81a4 12 1700000000 ${hex("a.txt")}`,
			`E 41ed 4096 1700000100 ${hex("sub dir")}`,
			`E a1ff 7 1700000200 ${hex("-rf")}`,
			`E 1180 0 1700000300 ${hex("fifo")}`,
			"END",
		]);
		expect(listing.entries).toEqual([
			{ name: "a.txt", type: "file", size: 12, mtime: 1_700_000_000_000 },
			{ name: "sub dir", type: "dir", size: 4096, mtime: 1_700_000_100_000 },
			{ name: "-rf", type: "link", size: 7, mtime: 1_700_000_200_000 },
			{ name: "fifo", type: "other", size: 0, mtime: 1_700_000_300_000 },
		]);
		expect(listing.truncated).toBe(false);
		expect(listing.unshown).toBe(0);
	});

	it("reads a time before 1970 as 1970 instead of refusing the folder", () => {
		const listing = parseVolumeListing([
			`E 81a4 3 -86400 ${hex("old")}`,
			"END",
		]);
		expect(listing.entries[0]?.mtime).toBe(0);
	});

	it("counts the names it cannot show: not text, a slash, a control character, an escape", () => {
		const listing = parseVolumeListing([
			`E 81a4 1 1 ${hex("fine")}`,
			"E 81a4 1 1 fffe41",
			`E 81a4 1 1 ${hex("a\nE 81a4 1 1 00")}`,
			`E 81a4 1 1 ${hex("a/b")}`,
			`E 81a4 1 1 ${hex("\u001b[31mred")}`,
			"END",
		]);
		expect(listing.entries.map((e) => e.name)).toEqual(["fine"]);
		expect(listing.unshown).toBe(4);
	});

	it("notes that the script stopped at its limit", () => {
		const listing = parseVolumeListing([
			`E 81a4 1 1 ${hex("a")}`,
			"TRUNCATED",
			"END",
		]);
		expect(listing.truncated).toBe(true);
	});

	it("refuses output that is not the protocol, and a listing that never ended", () => {
		for (const lines of [
			["hello", "END"],
			["E 81a4 1 1 zz", "END"],
			["E 81a4 1 1 abc", "END"],
			["E 81a4 -1 1 61", "END"],
			["E xyz 1 1 61", "END"],
			["END", `E 81a4 1 1 ${hex("late")}`],
			[`E 81a4 1 1 ${hex("a")}`],
			[],
		])
			expect(() => parseVolumeListing(lines), JSON.stringify(lines)).toThrow();
	});
});

describe("the mock host's volume read", () => {
	const run = async (
		driver: ReturnType<typeof createMockDocker>,
		over: Partial<VolumeReadSpec>,
	) => {
		const child = driver.readVolume(spec(over));
		const chunks: Buffer[] = [];
		for await (const chunk of child.stdout) chunks.push(chunk as Buffer);
		return Buffer.concat(chunks);
	};

	it("speaks the same protocol as the script: a header, then entries or the file", async () => {
		const driver = createMockDocker();
		driver.setVolumeFiles("myapp_data", {
			"/a.txt": "hello",
			"/sub/b.bin": { type: "file", content: Buffer.from([0, 1, 2]) },
			"/link": { type: "link" },
		});
		const list = (await run(driver, {})).toString("utf8").split("\n");
		expect(parseVolumeHeader(list[0] ?? "")).toEqual({ kind: "list" });
		const parsed = parseVolumeListing(list.slice(1, -1));
		expect(parsed.entries.map((e) => [e.name, e.type])).toEqual([
			["a.txt", "file"],
			["link", "link"],
			["sub", "dir"],
		]);
		const file = await run(driver, { op: "read", path: "/a.txt" });
		expect(file.toString("utf8")).toBe(
			"NEOVOL1 FILE 5 1700000000 1700000000 1\nhello",
		);
		const part = await run(driver, {
			op: "range",
			path: "/a.txt",
			offset: 1,
			length: 3,
		});
		expect(part.toString("utf8")).toBe(
			"NEOVOL1 FILE 5 1700000000 1700000000 1\nell",
		);
		const deep = await run(driver, { path: "/sub" });
		expect(deep.toString("utf8")).toContain(hex("b.bin"));
	});

	it("refuses a path that is missing, goes through a link, or is the wrong kind", async () => {
		const driver = createMockDocker();
		driver.setVolumeFiles("myapp_data", {
			"/a.txt": "x",
			"/link": { type: "link" },
			"/link/inside": "y",
		});
		const text = async (over: Partial<VolumeReadSpec>) =>
			(await run(driver, over)).toString("utf8").trim();
		expect(await text({ path: "/nope" })).toBe("NEOVOL1 ERR NOT_FOUND");
		expect(await text({ path: "/link" })).toBe("NEOVOL1 ERR LINK");
		expect(await text({ path: "/link/inside", op: "read" })).toBe(
			"NEOVOL1 ERR LINK",
		);
		expect(await text({ path: "/a.txt" })).toBe("NEOVOL1 ERR NOT_DIR");
		expect(await text({ path: "/", op: "read" })).toBe("NEOVOL1 ERR NOT_FILE");
	});

	it("stops at the entry limit and says so, and counts a read that was killed", async () => {
		const driver = createMockDocker();
		driver.setVolumeFiles(
			"myapp_data",
			Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`/f${i}`, "x"])),
		);
		const out = (await run(driver, { maxEntries: 3 })).toString("utf8");
		expect(out).toContain("TRUNCATED\n");
		expect(out.split("\n").filter((l) => l.startsWith("E "))).toHaveLength(3);
		const child = driver.readVolume(spec());
		child.kill();
		expect(driver.volumeReadKills.count).toBe(1);
		expect(driver.readVolumeCalls).toHaveLength(2);
	});

	it("applies the real driver's checks to its input", () => {
		const driver = createMockDocker();
		expect(() =>
			driver.readVolume(spec({ volume: "a,target=/etc" })),
		).toThrow();
		expect(() => driver.readVolume(spec({ path: "/a/../b" }))).toThrow();
	});
});
