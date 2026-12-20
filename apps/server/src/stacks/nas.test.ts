import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	createNasGate,
	isOnNas,
	nasPathFor,
	nfsOptions,
	nfsVolumeSpec,
	subdirSegments,
} from "./nas.js";
import { type FakeNas, fakeNas } from "./nas-test-support.js";

let root = "";
let nas: FakeNas;
beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "neo-nas-")));
	mkdirSync(join(root, "nas", "media", "film"), { recursive: true });
	mkdirSync(join(root, "plain"), { recursive: true });
	mkdirSync(join(root, "ro", "films"), { recursive: true });
	mkdirSync(join(root, "ro-other"), { recursive: true });
	mkdirSync(join(root, "roiso"), { recursive: true });
	mkdirSync(join(root, "rodown"), { recursive: true });
	nas = fakeNas(
		[
			{ name: "nas" },
			{ name: "plain", purposes: ["iso"] },
			{ name: "down", state: "unmounted" },
			{ name: "ro", readOnly: true },
			{ name: "roiso", readOnly: true, purposes: ["iso"] },
			{ name: "rodown", readOnly: true, state: "unmounted" },
		],
		root,
	);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const code = async (p: Promise<unknown>) =>
	p.then(
		() => null,
		(e: { code?: string; message?: string }) => `${e.code}: ${e.message}`,
	);

describe("subdirSegments", () => {
	test("a folder with .. is INVALID, so is the share root and an absolute path", () => {
		for (const bad of [
			"..",
			"a/../b",
			"a/./b/..",
			"",
			"/",
			"/etc",
			"a\\b",
			"a\nb",
		])
			expect(() => subdirSegments(bad), JSON.stringify(bad)).toThrow();
		expect(subdirSegments("media//film/")).toEqual(["media", "film"]);
	});
});

describe("nasPathFor", () => {
	test("a folder of a mounted share with the docker purpose gives its path", async () => {
		expect(await nasPathFor({ mount: "nas", subdir: "media/film" }, nas)).toBe(
			`${root}/nas/media/film`,
		);
	});

	test("the share root itself is refused", async () => {
		for (const subdir of ["", ".", "/", "//"])
			expect(await code(nasPathFor({ mount: "nas", subdir }, nas))).toMatch(
				/^INVALID/,
			);
	});

	describe("NG: the root of a read-only share, read-only", () => {
		test("is the mount point of the share", async () => {
			expect(
				await nasPathFor({ mount: "ro", subdir: "", readOnly: true }, nas),
			).toBe(`${root}/ro`);
		});

		test("is refused for a read-write share, :ro or not", async () => {
			for (const readOnly of [true, false, undefined])
				expect(
					await code(nasPathFor({ mount: "nas", subdir: "", readOnly }, nas)),
				).toBe("INVALID: Mount a folder inside the share, not the whole share");
		});

		test("is refused without an explicit read-only mount", async () => {
			for (const readOnly of [false, undefined])
				expect(
					await code(nasPathFor({ mount: "ro", subdir: "", readOnly }, nas)),
				).toMatch(/^INVALID: .*read-only \(:ro\)/);
		});

		test("is refused for a share without the docker purpose, and for an unknown one", async () => {
			expect(
				await code(
					nasPathFor({ mount: "roiso", subdir: "", readOnly: true }, nas),
				),
			).toMatch(/^INVALID: .*not set up for Docker/);
			expect(
				await code(
					nasPathFor({ mount: "nope", subdir: "", readOnly: true }, nas),
				),
			).toMatch(/^NOT_FOUND/);
		});

		test("is nas-down while the share is not mounted, never an empty local folder", async () => {
			expect(
				await code(
					nasPathFor({ mount: "rodown", subdir: "", readOnly: true }, nas),
				),
			).toBe(
				"CONFLICT: nas-down: rodown is not mounted; the stack starts when it is back",
			);
		});

		test("is refused when the mount point is a link", async () => {
			mkdirSync(join(root, "elsewhere"), { recursive: true });
			rmSync(join(root, "ro"), { recursive: true });
			symlinkSync(join(root, "elsewhere"), join(root, "ro"));
			expect(
				await code(
					nasPathFor({ mount: "ro", subdir: "", readOnly: true }, nas),
				),
			).toMatch(/^INVALID/);
		});

		test("does not widen the folder rules: .., links, a name that merely starts like the share, absolute paths", async () => {
			symlinkSync("/etc", join(root, "ro", "escape"));
			for (const subdir of ["..", "films/..", "../ro-other", "escape", "/ro"])
				expect(
					await code(nasPathFor({ mount: "ro", subdir, readOnly: true }, nas)),
					subdir,
				).toMatch(/^INVALID/);
			// a share named like a prefix of another is a different share
			for (const mount of ["r", "ro-other", "ro/films", "../ro"])
				expect(
					await code(nasPathFor({ mount, subdir: "", readOnly: true }, nas)),
					mount,
				).toMatch(/^NOT_FOUND/);
			// a folder of the read-only share is still a folder, :ro or not
			expect(
				await nasPathFor(
					{ mount: "ro", subdir: "films", readOnly: false },
					nas,
				),
			).toBe(`${root}/ro/films`);
		});
	});

	test("a share without the docker purpose is refused", async () => {
		expect(
			await code(nasPathFor({ mount: "plain", subdir: "x" }, nas)),
		).toMatch(/^INVALID: .*not set up for Docker/);
	});

	test("an unknown share and a hostile share name are NOT_FOUND", async () => {
		for (const mount of ["nope", "../nas", "nas/x", ""])
			expect(await code(nasPathFor({ mount, subdir: "media" }, nas))).toMatch(
				/^NOT_FOUND/,
			);
	});

	test("a symlink inside the share that points out of it is refused", async () => {
		symlinkSync("/etc", join(root, "nas", "escape"));
		symlinkSync("..", join(root, "nas", "media", "up"));
		expect(
			await code(nasPathFor({ mount: "nas", subdir: "escape" }, nas)),
		).toMatch(/^INVALID/);
		expect(
			await code(nasPathFor({ mount: "nas", subdir: "escape/passwd" }, nas)),
		).toMatch(/^INVALID/);
		// a link that stays inside the share is fine, one that leads to the share root is not
		expect(
			await code(nasPathFor({ mount: "nas", subdir: "media/up" }, nas)),
		).toMatch(/^INVALID/);
	});

	test("a share that is not mounted is nas-down, whatever the folder", async () => {
		mkdirSync(join(root, "down", "x"), { recursive: true });
		expect(await code(nasPathFor({ mount: "down", subdir: "x" }, nas))).toBe(
			"CONFLICT: nas-down: down is not mounted; the stack starts when it is back",
		);
	});

	test("a folder that does not exist yet is allowed (the deploy then fails instead of creating it)", async () => {
		expect(await nasPathFor({ mount: "nas", subdir: "new/place" }, nas)).toBe(
			`${root}/nas/new/place`,
		);
	});
});

describe("nfsVolumeSpec", () => {
	test("the options are exactly the fixed list plus version and ro/rw, never owner text", async () => {
		const spec = await nfsVolumeSpec(
			"vol1",
			{ mount: "nas", subdir: "media/film" },
			nas,
		);
		expect(spec).toEqual({
			name: "vol1",
			driver: "local",
			options: {
				type: "nfs",
				o: "addr=192.168.1.20,vers=3,rw,hard,timeo=150,retrans=3,noexec,nosuid,nodev,proto=tcp,nolock",
				device: ":/volume1/neo/media/film",
			},
			labels: {
				"dev.neo.managed": "1",
				"dev.neo.nas": "nas",
				"dev.neo.nas-addr": "192.168.1.20",
			},
		});
	});

	test("a read-only share gives a read-only volume; v4 has no nolock", async () => {
		const ro = await nfsVolumeSpec("v", { mount: "ro", subdir: "x" }, nas);
		expect(ro.options.o).toContain(",ro,");
		const share = (await nas.list())[0];
		if (!share) throw new Error("no share");
		share.spec.version = "4.2";
		expect(nfsOptions("10.0.0.5", share)).toBe(
			"addr=10.0.0.5,vers=4.2,rw,hard,timeo=150,retrans=3,noexec,nosuid,nodev",
		);
	});

	test("a hostile folder or volume name cannot add an option or leave the export", async () => {
		for (const subdir of ["a,rw", "a=b", "x/../../etc"]) {
			const spec = await nfsVolumeSpec(
				"v",
				{ mount: "nas", subdir },
				nas,
			).catch(() => null);
			// either refused, or the comma stays inside `device`, never in `o`
			if (spec) expect(spec.options.o).not.toContain(subdir);
		}
		for (const name of ["", "-x", "a b", "a,b", "../x", "x".repeat(70)])
			expect(
				await code(nfsVolumeSpec(name, { mount: "nas", subdir: "x" }, nas)),
			).toMatch(/^INVALID/);
	});

	test("a server name is resolved once, to an IPv4 address, at create", async () => {
		const named = fakeNas([{ name: "n", server: "nas.lan", export: "/e/" }]);
		let asked = 0;
		const spec = await nfsVolumeSpec(
			"v",
			{ mount: "n", subdir: "d" },
			named,
			async (host) => {
				asked++;
				expect(host).toBe("nas.lan");
				return "192.168.1.9";
			},
		);
		expect(asked).toBe(1);
		expect(spec.options.o).toContain("addr=192.168.1.9,");
		expect(spec.options.device).toBe(":/e/d");
		expect(spec.labels["dev.neo.nas-addr"]).toBe("192.168.1.9");
		expect(
			await code(
				nfsVolumeSpec(
					"v",
					{ mount: "n", subdir: "d" },
					named,
					async () => "::1",
				),
			),
		).toMatch(/^INVALID/);
	});
});

describe("isOnNas and the NAS gate", () => {
	test("isOnNas finds the share of a path below /mnt/neo/<name>/", async () => {
		const shares = await nas.list();
		expect(isOnNas("/mnt/neo/nas/media", shares)?.spec.name).toBe("nas");
		// the root of a share counts too: a bind of it needs the share as much as a folder does
		expect(isOnNas("/mnt/neo/nas", shares)?.spec.name).toBe("nas");
		expect(isOnNas("/mnt/neo/other/x", shares)).toBeNull();
		expect(isOnNas("/srv/x", shares)).toBeNull();
		expect(isOnNas("/mnt/neonas/x", shares)).toBeNull();
	});

	test("depsOf reads the share of every NAS path, also through .., and ignores other paths", () => {
		const gate = createNasGate(nas);
		expect(
			gate.depsOf([
				"/mnt/neo/nas/media",
				"/mnt/neo/nas",
				"/mnt/neo/ro/x/../y",
				"/mnt/neo/a/../b/c",
				"/srv/stacks/x",
				"/mnt/other/x",
			]),
		).toEqual([
			{ kind: "nas", share: "nas" },
			{ kind: "nas", share: "ro" },
			{ kind: "nas", share: "a" },
			{ kind: "nas", share: "b" },
		]);
	});

	test("ready: mounted is ok; a down share is nas-down and is started only when asked", async () => {
		const gate = createNasGate(nas);
		expect(await gate.ready({ kind: "nas", share: "nas" })).toEqual({
			ok: true,
			message: null,
		});
		const looked = await gate.ready(
			{ kind: "nas", share: "down" },
			{ start: false },
		);
		expect(looked).toEqual({
			ok: false,
			message:
				"nas-down: down is not mounted; the stack starts when it is back",
		});
		expect(nas.ensured).toEqual([]);
		await gate.ready({ kind: "nas", share: "down" });
		expect(nas.ensured).toEqual(["down"]);
		nas.mountOnEnsure = true;
		expect((await gate.ready({ kind: "nas", share: "down" })).ok).toBe(true);
	});

	test("ready: an unknown share and a share without the docker purpose are not ready", async () => {
		const gate = createNasGate(nas);
		expect((await gate.ready({ kind: "nas", share: "nope" })).ok).toBe(false);
		expect((await gate.ready({ kind: "nas", share: "plain" })).ok).toBe(false);
	});

	test("onReady fires when a share turns mounted, and not for other changes", () => {
		const gate = createNasGate(nas);
		const seen: string[] = [];
		const off = gate.onReady((d) =>
			seen.push(d.kind === "nas" ? d.share : "?"),
		);
		nas.set("down", "failed");
		nas.set("down", "mounted");
		off();
		nas.set("down", "mounted");
		expect(seen).toEqual(["down"]);
	});
});
