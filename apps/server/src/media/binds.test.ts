import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import {
	assertNoLink,
	imageRepo,
	isJellyfinImage,
	jellyfinService,
	resolveUnder,
} from "./binds.js";

// A typical Jellyfin stack: image jellyfin/jellyfin:latest, user 1000:1000, the render device, group 992 and
// the NAS movies folder at /media, read-only, next to the config and cache folders.
const STACK = {
	services: {
		jellyfin: {
			image: "jellyfin/jellyfin:latest",
			user: "1000:1000",
			devices: ["/dev/dri/renderD128:/dev/dri/renderD128"],
			group_add: ["992"],
			volumes: [
				{
					type: "bind",
					source: "/srv/stacks/jellyfin/config",
					target: "/config",
				},
				{
					type: "bind",
					source: "/srv/stacks/jellyfin/cache",
					target: "/cache",
				},
				{
					type: "bind",
					source: "/mnt/neo/movies",
					target: "/media",
					read_only: true,
				},
				{ type: "volume", source: "fonts", target: "/fonts" },
			],
		},
	},
};

describe("jellyfinService", () => {
	test("a typical Jellyfin stack", () => {
		expect(jellyfinService(STACK)).toEqual({
			service: "jellyfin",
			image: "jellyfin/jellyfin:latest",
			user: "1000:1000",
			groupAdd: ["992"],
			devices: ["/dev/dri/renderD128"],
			mediaBinds: [
				{ host: "/mnt/neo/movies", container: "/media", readOnly: true },
			],
		});
	});

	test("a stack without Jellyfin, and no compose at all, give null", () => {
		expect(
			jellyfinService({ services: { web: { image: "nginx:1" } } }),
		).toBeNull();
		expect(jellyfinService({ services: {} })).toBeNull();
		expect(jellyfinService(null)).toBeNull();
	});

	test.each([
		["jellyfin/jellyfin", true],
		["jellyfin/jellyfin:10.9.11", true],
		["docker.io/jellyfin/jellyfin:latest", true],
		["jellyfin/jellyfin@sha256:abc", true],
		["lscr.io/linuxserver/jellyfin:latest", true],
		["JELLYFIN/Jellyfin", true],
		["linuxserver/jellyfin", false],
		["jellyfin/jellyfin-extra", false],
		["example.com/jellyfin/jellyfin", false],
		["emby/embyserver", false],
	])("image %s -> %s", (image, expected) => {
		expect(isJellyfinImage(image)).toBe(expected);
	});

	test("imageRepo drops tag, digest and the docker.io prefix", () => {
		expect(imageRepo("registry:5000/a/b:1.2")).toBe("registry:5000/a/b");
		expect(imageRepo("docker.io/jellyfin/jellyfin:latest")).toBe(
			"jellyfin/jellyfin",
		);
	});

	test("the linuxserver image takes its user from PUID and PGID; defaults to 1000:1000", () => {
		const lsio = (environment: unknown, user?: string) =>
			jellyfinService({
				services: {
					jf: {
						image: "lscr.io/linuxserver/jellyfin",
						environment,
						...(user ? { user } : {}),
					},
				},
			})?.user;
		expect(lsio({ PUID: "1026", PGID: "100" })).toBe("1026:100");
		expect(lsio(["PUID=1026", "PGID=100", "TZ=UTC"])).toBe("1026:100");
		expect(lsio({ PUID: "1026" })).toBe("1026:1026");
		expect(lsio({})).toBe("1000:1000");
		expect(lsio({ PUID: "x; id" })).toBe("1000:1000");
		expect(lsio({ PUID: "1" }, "2000:2000")).toBe("2000:2000");
	});

	test("an odd user value falls back to the default, non-numeric groups and non-/dev devices are dropped", () => {
		const svc = jellyfinService({
			services: {
				jf: {
					image: "jellyfin/jellyfin",
					user: "root; id",
					group_add: ["video", 44, "993"],
					devices: [
						"/dev/dri/card0:/dev/dri/card0:rwm",
						{ source: "/dev/dri/renderD128", target: "/dev/dri/renderD128" },
						"/etc/passwd:/x",
						"/dev/sda:/dev/sda",
						"/dev/dri/../sda:/x",
					],
				},
			},
		});
		expect(svc).toMatchObject({
			user: "1000:1000",
			groupAdd: ["44", "993"],
			devices: ["/dev/dri/card0", "/dev/dri/renderD128"],
		});
	});

	test("a service that passes the /dev/dri directory gets the first render node", () => {
		const svc = jellyfinService({
			services: {
				jf: {
					image: "jellyfin/jellyfin",
					devices: ["/dev/dri:/dev/dri", { source: "/dev/dri/" }],
				},
			},
		});
		expect(svc?.devices).toEqual(["/dev/dri/renderD128"]);
	});

	test("binds at /config and /cache are not media, a trailing slash is ignored, relative sources are not binds of the host", () => {
		const svc = jellyfinService({
			services: {
				jf: {
					image: "jellyfin/jellyfin",
					volumes: [
						{ type: "bind", source: "/a", target: "/config/" },
						{ type: "bind", source: "/b/", target: "/media/" },
						{ type: "bind", source: "rel", target: "/rel" },
						"/legacy:/x",
					],
				},
			},
		});
		expect(svc?.mediaBinds).toEqual([
			{ host: "/b", container: "/media", readOnly: false },
		]);
	});
});

describe("resolveUnder", () => {
	test("a path below the root resolves", () => {
		expect(resolveUnder("/mnt/neo/movies", "a/b.mkv")).toBe(
			"/mnt/neo/movies/a/b.mkv",
		);
		expect(resolveUnder("/mnt/neo/movies/", "-rf.mkv")).toBe(
			"/mnt/neo/movies/-rf.mkv",
		);
	});
	test.each([
		["/etc/passwd"],
		["../x"],
		["a/../../x"],
		["a/.."],
		[""],
		["a\0b"],
	])("refuses %j", (rel) => {
		expect(() => resolveUnder("/mnt/neo/movies", rel)).toThrow();
	});
});

describe("assertNoLink", () => {
	const root = mkdtempSync(join(tmpdir(), "neo-binds-"));
	const outside = mkdtempSync(join(tmpdir(), "neo-binds-out-"));
	afterAll(() => {
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	});
	mkdirSync(join(root, "real"));
	writeFileSync(join(root, "real", "a.mkv"), "x");
	writeFileSync(join(outside, "b.mkv"), "x");
	symlinkSync(outside, join(root, "linked"));
	symlinkSync(join(root, "real", "a.mkv"), join(root, "real", "link.mkv"));

	test("a plain path passes", async () => {
		await expect(assertNoLink(root, "real/a.mkv")).resolves.toBeUndefined();
	});
	test("a link in the middle or at the end, a missing file and an escape are refused", async () => {
		await expect(assertNoLink(root, "linked/b.mkv")).rejects.toThrow(
			/symbolic link/,
		);
		await expect(assertNoLink(root, "real/link.mkv")).rejects.toThrow(
			/symbolic link/,
		);
		await expect(assertNoLink(root, "real/missing.mkv")).rejects.toThrow();
		await expect(assertNoLink(root, "../x")).rejects.toThrow();
	});
});
