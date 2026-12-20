import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	checkDpkgStatus,
	debianVersion,
	MAX_DPKG_STATUS_BYTES,
	NotCoveredError,
	readHostRootfsInput,
	sweepStaleRootfs,
	withRootfs,
} from "./rootfs.js";

let base: string;
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-rootfs-"));
});
afterEach(() => {
	rmSync(base, { recursive: true, force: true });
});

const STATUS = Buffer.from(
	"Package: bash\nStatus: install ok installed\nVersion: 5.2\n\nPackage: curl\nStatus: install ok installed\nVersion: 8.14\n",
);
const DEBIAN13 = { ID: "debian", VERSION_ID: "13", NAME: "Debian GNU/Linux" };

const listing = (dir: string): string[] => {
	const out: string[] = [];
	const walk = (rel: string) => {
		for (const name of readdirSync(join(dir, rel))) {
			const p = rel ? `${rel}/${name}` : name;
			if (statSync(join(dir, p)).isDirectory()) walk(p);
			else out.push(p);
		}
	};
	walk("");
	return out.sort();
};

describe("withRootfs", () => {
	test("holds exactly three files, with the derived debian_version, and is private", async () => {
		let seen: string[] = [];
		let dir = "";
		await withRootfs(
			{ osRelease: DEBIAN13, dpkgStatus: STATUS },
			join(base, "tmp"),
			async (r) => {
				dir = r.dir;
				seen = listing(r.dir);
				expect(r.packages).toBe(2);
				expect(readFileSync(join(r.dir, "etc/os-release"), "utf8")).toBe(
					'ID=debian\nVERSION_ID="13"\n',
				);
				expect(readFileSync(join(r.dir, "etc/debian_version"), "utf8")).toBe(
					"13\n",
				);
				expect(readFileSync(join(r.dir, "var/lib/dpkg/status"))).toEqual(
					STATUS,
				);
				expect(statSync(r.dir).mode & 0o777).toBe(0o700);
				expect(statSync(join(r.dir, "etc/debian_version")).mode & 0o777).toBe(
					0o600,
				);
				expect(statSync(join(base, "tmp")).mode & 0o777).toBe(0o700);
				expect(r.dir).toMatch(/\/scan-[0-9a-f]{16}$/);
			},
		);
		expect(seen).toEqual([
			"etc/debian_version",
			"etc/os-release",
			"var/lib/dpkg/status",
		]);
		expect(existsSync(dir)).toBe(false);
	});

	test("other os-release keys never reach the folder", async () => {
		await withRootfs(
			{
				osRelease: {
					...DEBIAN13,
					PRETTY_NAME: "x\nPWNED=1",
					HOME_URL: "http://x",
				},
				dpkgStatus: STATUS,
			},
			base,
			async (r) => {
				expect(
					readFileSync(join(r.dir, "etc/os-release"), "utf8"),
				).not.toContain("PWNED");
			},
		);
	});

	test("the folder is removed when the scan throws, and the error is passed on", async () => {
		let dir = "";
		await expect(
			withRootfs(
				{ osRelease: DEBIAN13, dpkgStatus: STATUS },
				base,
				async (r) => {
					dir = r.dir;
					throw new Error("trivy fell over");
				},
			),
		).rejects.toThrow("trivy fell over");
		expect(existsSync(dir)).toBe(false);
		expect(readdirSync(base)).toEqual([]);
	});

	test("a refused target writes nothing and calls nothing", async () => {
		let called = false;
		for (const input of [
			{ osRelease: { ID: "ubuntu", VERSION_ID: "24.04" }, dpkgStatus: STATUS },
			{ osRelease: DEBIAN13, dpkgStatus: Buffer.alloc(0) },
		]) {
			await expect(
				withRootfs(input, join(base, "never"), async () => {
					called = true;
				}),
			).rejects.toBeInstanceOf(NotCoveredError);
		}
		expect(called).toBe(false);
		expect(existsSync(join(base, "never"))).toBe(false);
	});

	test("two runs at once do not share a folder", async () => {
		const dirs = await Promise.all(
			[1, 2].map(() =>
				withRootfs(
					{ osRelease: DEBIAN13, dpkgStatus: STATUS },
					base,
					async (r) => r.dir,
				),
			),
		);
		expect(dirs[0]).not.toBe(dirs[1]);
	});
});

describe("debianVersion", () => {
	test.each([
		["13", "13"],
		["12", "12"],
		["11.9", "11.9"],
		["10.13.1", "10.13.1"],
		[" 13 ", "13"],
	])("VERSION_ID %j gives %s", (v, expected) => {
		expect(debianVersion({ ID: "debian", VERSION_ID: v })).toBe(expected);
	});

	test.each([
		["13; rm -rf /", "its Debian version is not a number"],
		["13\n14", "its Debian version is not a number"],
		["../13", "its Debian version is not a number"],
		["13.", "its Debian version is not a number"],
		[".13", "its Debian version is not a number"],
		["1.2.3.4", "its Debian version is not a number"],
		["1234", "its Debian version is not a number"],
		["13rc1", "its Debian version is not a number"],
		["\u0000", "its Debian version is not a number"],
		["1".repeat(500), "its Debian version is not a number"],
		["", "this Debian has no version number"],
	])("VERSION_ID %j is refused", (v, reason) => {
		expect(() => debianVersion({ ID: "debian", VERSION_ID: v })).toThrow(
			reason,
		);
	});

	test("a Debian without VERSION_ID (testing, unstable) is not covered", () => {
		expect(() => debianVersion({ ID: "debian" })).toThrow(NotCoveredError);
	});

	test.each([
		[
			{ ID: "ubuntu", VERSION_ID: "24.04" },
			"ubuntu is not Debian; only Debian is scanned",
		],
		[
			{ ID: "alpine", VERSION_ID: "3.20" },
			"alpine is not Debian; only Debian is scanned",
		],
		[
			{ ID: "linuxmint", ID_LIKE: "ubuntu debian", VERSION_ID: "22" },
			"linuxmint is not Debian",
		],
		[{ VERSION_ID: "13" }, "its operating system is not named"],
	])("%j is not covered", (osRelease, reason) => {
		expect(() => debianVersion(osRelease)).toThrow(reason);
	});

	test("the id is compared without case", () => {
		expect(debianVersion({ ID: "Debian", VERSION_ID: "13" })).toBe("13");
	});
});

describe("checkDpkgStatus", () => {
	test("counts the stanzas", () => {
		expect(checkDpkgStatus(STATUS)).toBe(2);
	});
	test("refuses empty, huge, binary and package-less files", () => {
		expect(() => checkDpkgStatus(Buffer.alloc(0))).toThrow("empty");
		expect(() =>
			checkDpkgStatus(Buffer.alloc(MAX_DPKG_STATUS_BYTES + 1, 65)),
		).toThrow("too large");
		expect(() => checkDpkgStatus(Buffer.from("Package: a\n\u0000"))).toThrow(
			"not text",
		);
		expect(() => checkDpkgStatus(Buffer.from("hello\nworld\n"))).toThrow(
			"names no package",
		);
	});
});

describe("readHostRootfsInput", () => {
	function fakeRoot(files: Record<string, string | Buffer>) {
		const root = join(base, "root");
		for (const [rel, data] of Object.entries(files)) {
			mkdirSync(join(root, rel, ".."), { recursive: true });
			writeFileSync(join(root, rel), data);
		}
		return root;
	}
	test("reads os-release (quotes removed) and the status file", async () => {
		const root = fakeRoot({
			"etc/os-release":
				'PRETTY_NAME="Debian GNU/Linux 13"\nID=debian\nVERSION_ID="13"\n# c\nnonsense\n',
			"var/lib/dpkg/status": STATUS,
		});
		const input = await readHostRootfsInput(root);
		expect(input.osRelease).toMatchObject({ ID: "debian", VERSION_ID: "13" });
		expect(input.dpkgStatus).toEqual(STATUS);
	});
	test("a missing file is not covered", async () => {
		await expect(readHostRootfsInput(fakeRoot({}))).rejects.toBeInstanceOf(
			NotCoveredError,
		);
		const root = fakeRoot({ "etc/os-release": "ID=debian\n" });
		await expect(readHostRootfsInput(root)).rejects.toThrow(
			"no dpkg status file",
		);
	});
	test("a huge os-release is not read", async () => {
		const root = fakeRoot({
			"etc/os-release": `ID=debian\n${"A".repeat(20000)}\n`,
			"var/lib/dpkg/status": STATUS,
		});
		await expect(readHostRootfsInput(root)).rejects.toThrow("too large");
	});
});

describe("sweepStaleRootfs", () => {
	test("removes old scan folders only, and leaves other names alone", async () => {
		const mk = (name: string, ageMs: number) => {
			const p = join(base, name);
			mkdirSync(p);
			writeFileSync(join(p, "f"), "x");
			const t = new Date(Date.now() - ageMs);
			utimesSync(p, t, t);
		};
		mk("scan-0123456789abcdef", 2 * 3600_000);
		mk("scan-fedcba9876543210", 60_000);
		mk("keep-me", 5 * 3600_000);
		mk("scan-not-hex-name!!!!", 5 * 3600_000);
		expect(await sweepStaleRootfs(base, Date.now())).toBe(1);
		expect(readdirSync(base).sort()).toEqual([
			"keep-me",
			"scan-fedcba9876543210",
			"scan-not-hex-name!!!!",
		]);
	});
	test("a missing directory is nothing to do", async () => {
		expect(await sweepStaleRootfs(join(base, "nope"), Date.now())).toBe(0);
	});
});
