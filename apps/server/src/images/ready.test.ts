import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	READY_SYSTEMS,
	ReadyGetInput,
	type ReadySystemId,
	readyImageName,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ChecksumError, type fetchToFile } from "../iso/download.js";
import { checksumIn, fetchReady, readySystem } from "./ready.js";

const fixture = (name: string) =>
	readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url));
const NOW = Date.UTC(2026, 11, 29);

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-ready-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

/** A maker's server: what it answers by address. An image is `checksum:<hex>`, whose checksum is taken for that. */
function maker(files: Record<string, () => Buffer>) {
	const asked: { url: string; hosts?: readonly string[] | undefined }[] = [];
	const fetch: typeof fetchToFile = async (url, file, opts) => {
		asked.push({ url: url.href, ...(opts.hosts ? { hosts: opts.hosts } : {}) });
		const content = files[url.href]?.();
		if (!content) throw new Error("The server answered 404");
		const named = /^checksum:(.+)$/.exec(content.toString("latin1"))?.[1];
		const hex =
			named ??
			createHash(opts.expected?.algo ?? "sha256")
				.update(content)
				.digest("hex");
		if (opts.expected && opts.expected.hex !== hex)
			throw new ChecksumError("Checksum mismatch");
		writeFileSync(file, content);
		return { bytes: content.length, sha256: hex, lastModified: NOW };
	};
	const get = (
		id: ReadySystemId,
		arch: "x86_64" | "aarch64" = "x86_64",
		newest?: number,
		now = NOW,
	) =>
		fetchReady(id, arch, join(dir, "image"), {
			fetch,
			dir,
			id: "abcdefghijkl",
			signal: new AbortController().signal,
			onList: () => {},
			onProgress: () => {},
			maxBytes: 1e9,
			now: () => now,
			newest,
			regional: { date: "dmy", time: "auto" },
		});
	return { asked, get };
}
const ALMA = "https://repo.almalinux.org/almalinux/9/cloud/x86_64/images/";
const ALMA_FILE = "AlmaLinux-9-GenericCloud-latest.x86_64.qcow2";
const ALMA_SUM =
	"8d1aefbea25472d141055c2aa0a9da383fae2a948d676de8a689b47f74c1ee5b";
const alma = (over: Record<string, () => Buffer> = {}) => ({
	[`${ALMA}CHECKSUM`]: () => fixture("almalinux-CHECKSUM"),
	[`${ALMA}CHECKSUM.asc`]: () => fixture("almalinux-CHECKSUM.asc"),
	[`${ALMA}${ALMA_FILE}`]: () => Buffer.from(`checksum:${ALMA_SUM}`),
	...over,
});
const DEBIAN = "https://cloud.debian.org/images/cloud/trixie/latest/";
const DEBIAN_FILE = "debian-13-generic-amd64.qcow2";
const debian = (image: Buffer, list = image) => ({
	[`${DEBIAN}SHA512SUMS`]: () =>
		Buffer.from(
			`${createHash("sha512").update(list).digest("hex")}  ${DEBIAN_FILE}\n`,
		),
	[`${DEBIAN}${DEBIAN_FILE}`]: () => image,
});

describe("the list", () => {
	test("every address is https on the maker's own host, and nothing in it is left open", () => {
		for (const system of READY_SYSTEMS)
			for (const arch of ["x86_64", "aarch64"] as const) {
				const word = system.arch[arch];
				const url = new URL(
					system.file.replace("<arch>", word),
					system.folder.replace("<arch>", word),
				);
				expect(url.protocol).toBe("https:");
				expect(url.href).not.toMatch(/[<>?#]/);
				expect([
					"cloud.debian.org",
					"cloud-images.ubuntu.com",
					"repo.almalinux.org",
					"dl.rockylinux.org",
				]).toContain(url.hostname);
			}
	});

	test.each([
		["debian-13", "x86_64", "debian-13-generic-amd64-20261229.qcow2"],
		[
			"ubuntu-26.04",
			"aarch64",
			"ubuntu-26.04-server-cloudimg-arm64-20261229.img",
		],
		["almalinux-9", "x86_64", "AlmaLinux-9-GenericCloud.x86_64-20261229.qcow2"],
		["rocky-9", "aarch64", "Rocky-9-GenericCloud-Base.aarch64-20261229.qcow2"],
	] as const)("%s for %s is called %s", (id, arch, name) => {
		expect(readyImageName(readySystem(id), arch, "20261229")).toBe(name);
	});

	test.each([
		{ id: "arch-linux" },
		{ id: "../../x" },
		{ id: "debian-13", url: "https://example.com/x.qcow2" },
		{ id: "debian-13", folder: "https://example.com/" },
		{ id: "debian-13", name: "x.qcow2" },
		{},
	])("a client cannot say more than a system of the list: %j", (input) => {
		expect(ReadyGetInput.safeParse(input).success).toBe(false);
	});
});

describe("a maker's list of checksums", () => {
	test("the three styles, from the real files", () => {
		expect(
			checksumIn(
				fixture("ubuntu-SHA256SUMS").toString(),
				"ubuntu-24.04-server-cloudimg-amd64.img",
				"sha256",
			),
		).toBe("ce8aacfc51dca2628edf87901336f21d0443bb9961d8523e727f33d76c2c77e2");
		expect(
			checksumIn(fixture("almalinux-CHECKSUM").toString(), ALMA_FILE, "sha256"),
		).toBe(ALMA_SUM);
		expect(
			checksumIn(
				fixture("rocky-CHECKSUM").toString(),
				"Rocky-9-GenericCloud-Base.latest.aarch64.qcow2",
				"sha256",
			),
		).toBe("5fe11a8bb45c1e7e8b51f4dd9bb21c7b79aef29dffcfa61b52b9a82ac1cd1c38");
		expect(
			checksumIn(
				fixture("debian-SHA512SUMS").toString(),
				DEBIAN_FILE,
				"sha512",
			),
		).toMatch(/^[0-9a-f]{118}64aa4a1c4e|64aa4a1c4eb8e18fcbcf8fb953c96$/);
	});

	const A = "a".repeat(64);
	test.each([
		["no line", `${A}  other.img\n`],
		["two lines", `${A}  x.img\n${A}  x.img\n`],
		["a checksum that is too short", `${"a".repeat(40)}  x.img\n`],
		["another algorithm", `SHA512 (x.img) = ${"a".repeat(128)}\n`],
		["a name that only contains it", `${A}  sub/x.img\n${A}  x.img.old\n`],
		["an error page", "<html>404</html>"],
	])("%s: nothing is taken", (_what, list) => {
		expect(() => checksumIn(list, "x.img", "sha256")).toThrow(
			"The maker's list has no single checksum for x.img",
		);
	});
});

describe("fetching", () => {
	test("list, signature, image, in this order; the two small files do not stay", async () => {
		const m = maker(alma());
		await expect(m.get("almalinux-9")).resolves.toMatchObject({
			sha256: ALMA_SUM,
		});
		expect(m.asked.map((a) => a.url)).toEqual([
			`${ALMA}CHECKSUM`,
			`${ALMA}CHECKSUM.asc`,
			`${ALMA}${ALMA_FILE}`,
		]);
		expect(readdirSync(dir)).toEqual(["image"]);
	});

	test.each([
		[
			"a changed list",
			{
				[`${ALMA}CHECKSUM`]: () =>
					Buffer.from(
						fixture("almalinux-CHECKSUM")
							.toString()
							.replaceAll(ALMA_SUM, "e".repeat(64)),
					),
			},
			/not signed by its maker/,
		],
		[
			"a signature of someone else",
			{ [`${ALMA}CHECKSUM.asc`]: () => fixture("rocky-CHECKSUM.asc") },
			/not signed by its maker/,
		],
		[
			"an empty signature",
			{ [`${ALMA}CHECKSUM.asc`]: () => Buffer.alloc(0) },
			/not signed by its maker/,
		],
	])("%s stops it before the image is asked for", async (_what, over, why) => {
		const m = maker(alma(over));
		await expect(m.get("almalinux-9")).rejects.toThrow(why);
		expect(m.asked.map((a) => a.url)).not.toContain(`${ALMA}${ALMA_FILE}`);
		expect(readdirSync(dir)).toEqual([]);
	});

	test("a missing signature stops it too: the checksum alone is never taken instead", async () => {
		const files = alma();
		delete (files as Record<string, unknown>)[`${ALMA}CHECKSUM.asc`];
		const m = maker(files);
		await expect(m.get("almalinux-9")).rejects.toThrow(
			"The signature of AlmaLinux 9 could not be fetched, so the image is not used",
		);
		expect(existsSync(join(dir, "image"))).toBe(false);
	});

	test("a system without a signature: its list comes from the maker's own host only, the image may come from a mirror", async () => {
		const m = maker(debian(Buffer.from("image")));
		await m.get("debian-13");
		expect(m.asked).toEqual([
			{ url: `${DEBIAN}SHA512SUMS`, hosts: ["cloud.debian.org"] },
			{ url: `${DEBIAN}${DEBIAN_FILE}` },
		]);
	});

	test("an old list that is served again is refused, although its signature is good", async () => {
		const m = maker(alma());
		const { listAt } = await m.get("almalinux-9");
		expect(listAt).toBeLessThan(NOW);
		await m.get("almalinux-9", "x86_64", listAt as number);
		rmSync(join(dir, "image"));
		m.asked.length = 0;
		await expect(
			m.get("almalinux-9", "x86_64", (listAt as number) + 1000),
		).rejects.toThrow(
			/is from \d+ [A-Z][a-z]+ \d{4}, older than the one neod has seen.*by its address, with the checksum/,
		);
		expect(m.asked.some((a) => a.url.endsWith(".qcow2"))).toBe(false);
		expect(existsSync(join(dir, "image"))).toBe(false);
	});

	test("a computer whose clock is behind reads that, and not that the maker did not sign", async () => {
		const m = maker(alma());
		const { listAt } = await m.get("almalinux-9");
		rmSync(join(dir, "image"));
		m.asked.length = 0;
		const day = 24 * 3_600_000;
		const at = listAt as number;
		await expect(
			m.get("almalinux-9", "x86_64", undefined, at - 2 * day),
		).rejects.toThrow(/clock of this computer/);
		expect(m.asked.some((a) => a.url.endsWith(".qcow2"))).toBe(false);
		// a little behind is no reason
		await m.get("almalinux-9", "x86_64", undefined, at - day / 2);
		// and a list that was changed is still called that
		await expect(
			maker(alma({ [`${ALMA}CHECKSUM`]: () => Buffer.from("changed") })).get(
				"almalinux-9",
				"x86_64",
				undefined,
				at - 2 * day,
			),
		).rejects.toThrow(/not signed by its maker/);
	});

	test("a list that nobody signs has only the day its server says, which refuses nothing", async () => {
		const image = Buffer.from("image");
		const got = await maker(debian(image)).get(
			"debian-13",
			"x86_64",
			NOW + 1000,
		);
		expect(got.listAt).toBe(NOW);
	});

	test("an image that does not have the checksum is not used, and asked for once only", async () => {
		const m = maker(debian(Buffer.from("changed"), Buffer.from("image")));
		await expect(m.get("debian-13")).rejects.toThrow("Checksum mismatch");
		expect(m.asked.filter((a) => a.url.endsWith(".qcow2"))).toHaveLength(1);
		expect(existsSync(join(dir, "image"))).toBe(false);
	});

	test("a build that was replaced in between is fetched by its new list, once", async () => {
		let lists = 0;
		const image = Buffer.from("new");
		const files = debian(image);
		const good = files[`${DEBIAN}SHA512SUMS`] as () => Buffer<ArrayBuffer>;
		files[`${DEBIAN}SHA512SUMS`] = () =>
			++lists === 1
				? Buffer.from(`${"0".repeat(128)}  ${DEBIAN_FILE}\n`)
				: good();
		const m = maker(files);
		await m.get("debian-13");
		expect(m.asked).toHaveLength(4);
		expect(readFileSync(join(dir, "image")).toString()).toBe("new");
	});
});
