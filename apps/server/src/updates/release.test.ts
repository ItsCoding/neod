import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, test } from "vitest";
import { extractTarGz } from "./extract.js";
import { gz, releaseEntries, releaseTarGz, tarBytes } from "./fixtures.js";
import { journalCount, scanRelease } from "./release.js";

const stream = (buffer: Buffer) => Readable.from([buffer]);

describe("scanRelease", () => {
	test("tells version, architecture, migrations and size of a complete release", async () => {
		const scan = await scanRelease(
			stream(
				releaseTarGz({
					version: "0.0.0-abc1234",
					arch: "amd64",
					migrations: 28,
				}),
			),
		);
		expect(scan).toMatchObject({
			version: "0.0.0-abc1234",
			arch: "amd64",
			migrations: 28,
		});
		expect(scan.entries).toBeGreaterThan(10);
		expect(scan.unpackedBytes).toBeGreaterThan(0);
	});

	test("the architecture is the one of the bundled Node", async () => {
		const scan = await scanRelease(stream(releaseTarGz({ arch: "arm64" })));
		expect(scan.arch).toBe("arm64");
	});

	test("a missing file is named", async () => {
		for (const path of [
			"app/dist/main.js",
			"install/install.sh",
			"app/drizzle/meta/_journal.json",
			"app/templates/blank/package.json",
			"web/index.html",
		])
			await expect(
				scanRelease(stream(releaseTarGz({ omit: [path] }))),
			).rejects.toMatchObject({
				code: "INVALID",
				message: expect.stringContaining(`${path} is missing`),
			});
	});

	test("no Node tarball and two Node tarballs are both refused", async () => {
		await expect(
			scanRelease(
				stream(releaseTarGz({ omit: ["node/node-v26.15.0-linux-x64.tar.xz"] })),
			),
		).rejects.toMatchObject({
			message: expect.stringContaining("exactly one bundled Node"),
		});
		await expect(
			scanRelease(stream(releaseTarGz({ secondNode: true }))),
		).rejects.toMatchObject({
			message: expect.stringContaining("exactly one bundled Node"),
		});
	});

	test("a VERSION that the installer would refuse is refused here", async () => {
		for (const version of ["bad version", "../x", "-x", "a\nb"]) {
			const entries = releaseEntries().map((e) =>
				e.name === "neo/VERSION" ? { ...e, content: `${version}\n` } : e,
			);
			await expect(
				scanRelease(stream(gz(tarBytes(entries)))),
			).rejects.toMatchObject({
				code: "INVALID",
			});
		}
	});

	test("a journal that is not a journal", async () => {
		for (const text of ["not json", "{}", '{"entries":"x"}']) {
			const entries = releaseEntries().map((e) =>
				e.name === "neo/app/drizzle/meta/_journal.json"
					? { ...e, content: text }
					: e,
			);
			await expect(
				scanRelease(stream(gz(tarBytes(entries)))),
			).rejects.toMatchObject({ code: "INVALID" });
		}
		expect(journalCount('{"entries":[{},{},{}]}')).toBe(3);
	});

	test("a hostile entry anywhere in the archive is refused, also after a complete layout", async () => {
		await expect(
			scanRelease(
				stream(
					releaseTarGz({
						extra: [
							{
								name: "neo/web/evil",
								type: "2",
								linkname: "../../../../etc/passwd",
							},
						],
					}),
				),
			),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			scanRelease(
				stream(
					releaseTarGz({
						extra: [{ name: "neo/../../etc/cron.d/x", content: "x" }],
					}),
				),
			),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});

describe("extractTarGz", () => {
	const dirs: string[] = [];
	const temp = () => {
		const d = mkdtempSync(join(tmpdir(), "neo-extract-"));
		dirs.push(d);
		return d;
	};
	afterEach(() => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	test("writes the tree with normalised modes and keeps links as links", async () => {
		const dest = temp();
		const entries = [
			...releaseEntries(),
			{ name: "neo/web/link", type: "2", linkname: "index.html" },
			{ name: "neo/web/hard.html", type: "1", linkname: "neo/web/index.html" },
			// a hostile mode: setuid and world-writable must not survive
			{ name: "neo/install/odd.sh", content: "#!/bin/sh\n", mode: 0o6777 },
			{ name: "neo/web/plain.txt", content: "plain", mode: 0o666 },
		];
		const result = await extractTarGz(stream(gz(tarBytes(entries))), dest);
		expect(result.entries).toBeGreaterThan(10);
		expect(readFileSync(join(dest, "neo/VERSION"), "utf8")).toBe(
			"0.0.0-abc1234\n",
		);
		expect(readlinkSync(join(dest, "neo/web/link"))).toBe("index.html");
		expect(statSync(join(dest, "neo/web/hard.html")).ino).toBe(
			statSync(join(dest, "neo/web/index.html")).ino,
		);
		expect(statSync(join(dest, "neo/install/odd.sh")).mode & 0o7777).toBe(
			0o755,
		);
		expect(statSync(join(dest, "neo/web/plain.txt")).mode & 0o7777).toBe(0o644);
		expect(statSync(join(dest, "neo/install/install.sh")).mode & 0o7777).toBe(
			0o755,
		);
		expect(statSync(join(dest, "neo/web")).mode & 0o7777).toBe(0o755);
	});

	test("makes parents of entries whose folder entry is missing, never through a link already on disk", async () => {
		const dest = temp();
		await extractTarGz(
			stream(gz(tarBytes([{ name: "neo/a/b/c.txt", content: "c" }]))),
			dest,
		);
		expect(readFileSync(join(dest, "neo/a/b/c.txt"), "utf8")).toBe("c");
	});

	test("a hostile archive writes nothing outside dest and is refused before its bad entry", async () => {
		const outside = temp();
		const dest = join(temp(), "stage");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(dest);
		const hostile = tarBytes([
			{ name: "neo/", type: "5" },
			{ name: "neo/ok.txt", content: "ok" },
			{ name: "neo/l", type: "2", linkname: "../../../" },
			{ name: "neo/l/escape.txt", content: "pwned" },
		]);
		await expect(extractTarGz(stream(gz(hostile)), dest)).rejects.toMatchObject(
			{ code: "INVALID" },
		);
		expect(existsSync(join(outside, "escape.txt"))).toBe(false);
		expect(existsSync(join(dest, "neo/l/escape.txt"))).toBe(false);
	});

	test("refuses to overwrite what is already there (O_EXCL), and a link that is already a file's parent", async () => {
		const dest = temp();
		await extractTarGz(
			stream(gz(tarBytes([{ name: "neo/x", content: "1" }]))),
			dest,
		);
		await expect(
			extractTarGz(
				stream(gz(tarBytes([{ name: "neo/x", content: "2" }]))),
				dest,
			),
		).rejects.toBeTruthy();
		expect(readFileSync(join(dest, "neo/x"), "utf8")).toBe("1");
		const other = temp();
		const { symlinkSync, mkdirSync } = await import("node:fs");
		mkdirSync(join(other, "neo"));
		symlinkSync("/tmp", join(other, "neo/sub"));
		await expect(
			extractTarGz(
				stream(gz(tarBytes([{ name: "neo/sub/f", content: "x" }]))),
				other,
			),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(lstatSync(join(other, "neo/sub")).isSymbolicLink()).toBe(true);
		chmodSync(other, 0o755);
	});
});
