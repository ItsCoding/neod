import { readFileSync } from "node:fs";
import type { ComposeModel } from "@neo/host";
import { describe, expect, test } from "vitest";
import {
	acknowledgeable,
	codesOf,
	isRefusedPath,
	matchRefused,
	neoFolders,
	newRisks,
	refusedPaths,
	riskFlags,
} from "./risk.js";

// The fixtures were captured with Compose on the dev target, project folder /srv/fixture.
const DIR = "/srv/fixture";
const model = (name: string, kind: "config" | "raw" = "config") =>
	JSON.parse(
		readFileSync(
			new URL(`./__fixtures__/${name}.${kind}.json`, import.meta.url),
			"utf8",
		),
	) as ComposeModel;
const codes = (name: string) =>
	riskFlags(model(name), DIR)
		.map((f) => f.code)
		.sort();

describe("riskFlags (D8)", () => {
	test("privileged.compose.yaml is privileged", () => {
		expect(codes("privileged")).toEqual(["privileged"]);
	});

	test("socket.compose.yaml reaches the docker socket and a bind outside the roots", () => {
		expect(codes("socket")).toEqual(["bind_outside_roots", "docker_socket"]);
	});

	test("hostnet.compose.yaml is network_mode_host", () => {
		expect(codes("hostnet")).toEqual(["network_mode_host"]);
	});

	test("clean.compose.yaml has no flag", () => {
		expect(codes("clean")).toEqual([]);
	});

	test("every other flag of D8 is found", () => {
		expect(codes("caps")).toEqual([
			"cap_add",
			"cgroup_parent",
			"devices",
			"ipc_host",
			"pid_host",
			"published_ports",
			"security_opt_unconfined",
			"sysctls",
			"userns_host",
		]);
	});

	test("binds below the project, /srv, /mnt and /media are not outside; /opt is", () => {
		const flags = riskFlags(model("binds"), DIR).filter(
			(f) => f.code === "bind_outside_roots",
		);
		expect(flags).toHaveLength(1);
		expect(flags[0]?.message).toContain("/opt/media");
	});

	test("a folder that contains the socket counts as the socket", () => {
		const m: ComposeModel = {
			services: {
				a: {
					volumes: [{ type: "bind", source: "/var/run", target: "/x" }],
				},
			},
		};
		expect(riskFlags(m, DIR).map((f) => f.code)).toContain("docker_socket");
	});
});

describe("refusedPaths (D7)", () => {
	test("env-outside.compose.yaml (env_file into /var/lib/neo) is a refused-path error", () => {
		const issues = refusedPaths(model("env-outside", "raw"), DIR);
		expect(issues).toHaveLength(1);
		expect(issues[0]).toMatchObject({
			severity: "error",
			code: "refused-path",
			service: "app",
		});
		expect(issues[0]?.message).toContain("/var/lib/neo/x");
	});

	test("config-file.compose.yaml (configs file in /var/lib/neo) is refused", () => {
		const issues = refusedPaths(model("config-file"), DIR);
		expect(issues.map((i) => i.code)).toEqual(["refused-path"]);
		expect(issues[0]?.service).toBeNull();
	});

	test("an env_file outside the project folder, not in the refused list, is an env-file error", () => {
		const m: ComposeModel = {
			services: { a: { env_file: [{ path: "/srv/other/.env" }] } },
		};
		expect(refusedPaths(m, DIR).map((i) => i.code)).toEqual(["env-file"]);
		const inside: ComposeModel = {
			services: { a: { env_file: ["/srv/fixture/app.env"] } },
		};
		expect(refusedPaths(inside, DIR)).toEqual([]);
	});

	test("bind sources, build contexts and local-volume devices are judged too", () => {
		const m: ComposeModel = {
			services: {
				a: {
					volumes: [{ type: "bind", source: "/etc/shadow", target: "/s" }],
					build: { context: "/var/lib/docker" },
				},
			},
			volumes: { v: { driver_opts: { device: "/root/data" } } },
		};
		expect(refusedPaths(m, DIR)).toHaveLength(3);
	});

	test("a folder of a data disk is the owner's to use; the whole disk and what neod keeps there are not", () => {
		const bind = (source: string): ComposeModel => ({
			services: { a: { volumes: [{ type: "bind", source, target: "/d" }] } },
		});
		expect(refusedPaths(bind("/srv/disks/disk1/films"), DIR)).toEqual([]);
		for (const [source, why] of [
			["/srv/disks", /not the whole disk/],
			["/srv/disks/disk1", /not the whole disk/],
			["/srv/disks/disk1/neod/drop", /keeps its own things/],
			["/srv/disks/disk2/.neod-disk", /keeps its own things/],
			["/srv/disks/disk9/x", /no data disk/],
		] as const) {
			const issues = refusedPaths(bind(source), DIR);
			expect(
				issues.map((i) => i.code),
				source,
			).toEqual(["refused-path"]);
			expect(issues[0]?.message, source).toMatch(why);
		}
		// a volume of the local driver reaches the same places
		expect(
			refusedPaths(
				{
					services: {},
					volumes: { v: { driver_opts: { device: "/srv/disks/disk1/neod" } } },
				},
				DIR,
			),
		).toHaveLength(1);
	});

	test("clean and caps fixtures have nothing refused", () => {
		expect(refusedPaths(model("clean"), DIR)).toEqual([]);
		expect(refusedPaths(model("caps"), DIR)).toEqual([]);
		expect(refusedPaths(model("socket"), DIR)).toEqual([]);
	});

	test("the iCloud worker's image name is neod's: no service may take it, built or not", () => {
		for (const image of [
			"local/neo-icloud:3beb8d00b25a",
			"local/neo-icloud",
			"local/neo-icloud@sha256:" + "a".repeat(64),
		]) {
			const m: ComposeModel = {
				services: { a: { image, build: { context: "/srv/fixture" } } },
			};
			const issues = refusedPaths(m, DIR);
			expect(issues.map((i) => i.code)).toEqual(["refused-path"]);
			expect(issues[0]?.service).toBe("a");
		}
		const other: ComposeModel = {
			services: {
				a: { image: "local/neo-icloud-x:1" },
				b: { image: "docker.io/local/neo-icloud-x:1" },
				c: { image: "neo-icloud" },
			},
		};
		expect(refusedPaths(other, DIR)).toEqual([]);
	});

	// Docker reads docker.io/local/x as local/x, and a build names its image in tags
	test("the iCloud worker's name is refused spelled with docker.io, and as a build tag", () => {
		for (const image of [
			"docker.io/local/neo-icloud:1",
			"index.docker.io/local/neo-icloud",
			"registry-1.docker.io/local/neo-icloud:1",
			"docker.io/library/local/neo-icloud",
		]) {
			const m: ComposeModel = { services: { a: { image } } };
			expect(
				refusedPaths(m, DIR).map((i) => i.code),
				image,
			).toEqual(["refused-path"]);
		}
		for (const tags of [
			["local/neo-icloud:mine"],
			["x:1", "docker.io/local/neo-icloud"],
		]) {
			const m: ComposeModel = {
				services: { a: { build: { context: "/srv/fixture", tags } } },
			};
			const issues = refusedPaths(m, DIR);
			expect(
				issues.map((i) => i.code),
				tags.join(),
			).toEqual(["refused-path"]);
			expect(issues[0]?.service).toBe("a");
		}
		// the interpolated model may drop what the raw one has
		const raw: ComposeModel = {
			services: {
				a: { build: { context: "/srv/fixture", tags: ["local/neo-icloud"] } },
			},
		};
		const bare: ComposeModel = { services: { a: {} } };
		expect(
			refusedPaths(bare, DIR, raw).map((i) => i.code),
			"raw",
		).toEqual(["refused-path"]);
	});

	test("a path with .. that lands in a refused folder is refused", () => {
		const m: ComposeModel = {
			services: {
				a: {
					volumes: [
						{ type: "bind", source: "/srv/../var/lib/neo/x", target: "/s" },
					],
				},
			},
		};
		expect(refusedPaths(m, DIR)).toHaveLength(1);
	});
});

describe("the refused path list", () => {
	test("covers the D7 entries and their children, not look-alikes", () => {
		for (const p of [
			"/",
			"/var/lib/neo",
			"/var/lib/neo/secret.key",
			"/etc/neo/neo.env",
			"/opt/neo/app",
			"/run/neo",
			"/var/lib/docker/volumes",
			"/var/lib/containerd",
			// ... on a data disk
			"/srv/disks/disk1/neod/docker/containerd",
			"/var/lib/libvirt/images",
			"/etc/shadow",
			"/etc/sudoers",
			"/etc/sudoers.d/x",
			"/root",
			"/root/.ssh",
			"/boot",
			"/proc/1",
			"/sys/kernel",
			"/etc",
			"/etc/cron.d/x",
			"/usr/bin",
			"/dev/sda",
			"/var/lib/neo-gateway",
			"/var/run/neo",
			"/srv",
			"/srv/stacks",
			"/mnt/neo",
			"/etc/../var/lib/neo/secret.key",
		])
			expect(isRefusedPath(p), p).toBe(true);
		for (const p of [
			"/var/lib/neo-other",
			"/var/lib",
			"/srv/stacks/jellyfin",
			"/opt/neox",
			"/rooted",
			"/mnt/neo/nas/media",
			"/run",
			"/var/run",
		])
			expect(isRefusedPath(p), p).toBe(false);
	});

	test("an exact refused path refuses that path only, not its children", () => {
		const lists = { prefix: [], exact: ["/srv/neo-block"] } as const;
		expect(matchRefused("/srv/neo-block", lists)).toBe(true);
		expect(matchRefused("/srv/neo-block/vol1", lists)).toBe(false);
		expect(matchRefused("/srv", lists)).toBe(false);
	});
});

describe("newRisks", () => {
	test("reports only additions", () => {
		expect(
			newRisks(
				["privileged|a|true", "cap_add|a|NET_ADMIN"],
				["privileged|a|true"],
			),
		).toEqual(["cap_add|a|NET_ADMIN"]);
		expect(
			newRisks(["privileged|a|true"], ["privileged|a|true", "devices|a|x"]),
		).toEqual([]);
		expect(newRisks([], ["privileged|a|true"])).toEqual([]);
	});

	test("the same code on another service, or with another value, is new", () => {
		const deployed = [
			"privileged|a|true",
			"bind_outside_roots|a|/home/user/media",
		];
		expect(newRisks(["privileged|b|true"], deployed)).toEqual([
			"privileged|b|true",
		]);
		expect(newRisks(["bind_outside_roots|a|/etc/cron.d"], deployed)).toEqual([
			"bind_outside_roots|a|/etc/cron.d",
		]);
		expect(
			codesOf(["privileged|b|true", "privileged|c|true", "devices|a|x"]),
		).toEqual(["privileged", "devices"]);
	});

	test("published_ports is informational", () => {
		expect(newRisks(["published_ports|a|"], [])).toEqual([]);
		expect(acknowledgeable(["published_ports", "privileged"])).toEqual([
			"privileged",
		]);
	});
});

describe("G1-7 m-27: neod's own folders wherever neo.env puts them", () => {
	test("the stacks state folder, jobs, database and key folders are refused, and so is a folder above them", () => {
		const keys = ["NEO_STACKS_STATE", "NEO_JOBS_DIR", "NEO_DB"] as const;
		const before = keys.map((k) => process.env[k]);
		process.env.NEO_STACKS_STATE = "/srv/neo-state/stacks";
		process.env.NEO_JOBS_DIR = "/data/neo-jobs";
		process.env.NEO_DB = "/data/neo-db/neo.db";
		try {
			for (const p of [
				"/srv/neo-state/stacks",
				"/srv/neo-state/stacks/abc/git/config",
				"/data/neo-jobs/x",
				"/data/neo-db",
			])
				expect(isRefusedPath(p), p).toBe(true);
			expect(isRefusedPath("/srv/neo-statement")).toBe(false);
			const issues = refusedPaths(
				{
					services: {
						a: {
							image: "busybox",
							volumes: [
								{
									type: "bind",
									source: "/srv/neo-state",
									target: "/x",
								},
							],
						},
					},
				} as unknown as ComposeModel,
				"/srv/stacks/a",
			);
			expect(issues.length).toBeGreaterThan(0);
		} finally {
			keys.forEach((k, i) => {
				const v = before[i];
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			});
		}
	});
});

// A git stack whose compose file is `deploy/neo/compose.yaml`: Compose resolves `../..` from that folder (the checkout
// root); the model it prints holds the absolute path.
describe("a git compose file in a subfolder (relative paths start from its folder)", () => {
	const dirs = {
		root: "/srv/stacks/news",
		base: "/srv/stacks/news/deploy/neo",
	};
	const build = (context: string): ComposeModel => ({
		services: { webapp: { build: { context, dockerfile: "Dockerfile" } } },
	});

	test("the checkout root as a build context is allowed (`../..` from deploy/neo)", () => {
		expect(refusedPaths(build("/srv/stacks/news"), dirs)).toEqual([]);
	});

	test("a context above the checkout stays refused, and the message says where relative paths start", () => {
		for (const context of ["/srv/stacks", "/srv"]) {
			const issues = refusedPaths(build(context), dirs);
			expect(issues).toHaveLength(1);
			expect(issues[0]?.code).toBe("refused-path");
			expect(issues[0]?.message).toContain(
				"its relative paths start from deploy/neo",
			);
		}
	});

	test("a relative path that is still relative is judged from the compose file's folder", () => {
		// `../../..` from deploy/neo is /srv/stacks; `../..` is the checkout
		expect(refusedPaths(build("../../.."), dirs)).toHaveLength(1);
		expect(refusedPaths(build("../.."), dirs)).toEqual([]);
		// the same value from the checkout root would have left it
		expect(refusedPaths(build("../.."), "/srv/stacks/news")).toHaveLength(1);
	});

	test("an env_file is judged from the compose file's folder and must stay inside the checkout", () => {
		const env = (file: string): ComposeModel => ({
			services: { a: { env_file: [file] } },
		});
		expect(refusedPaths(env("../../.env"), dirs)).toEqual([]);
		expect(refusedPaths(env("./app.env"), dirs)).toEqual([]);
		expect(
			refusedPaths(env("../../../x.env"), dirs).map((i) => i.code),
		).toEqual(["env-file"]);
	});

	test("a compose file at the root is judged exactly as before (no extra text in the message)", () => {
		const root = { root: "/srv/stacks/news", base: "/srv/stacks/news" };
		const a = refusedPaths(build("/srv"), root);
		const b = refusedPaths(build("/srv"), "/srv/stacks/news");
		expect(a).toEqual(b);
		expect(a[0]?.message).not.toContain("start from");
	});

	test("bind sources below the checkout resolve from the compose file's folder in the flags", () => {
		const m: ComposeModel = {
			services: {
				a: { volumes: [{ type: "bind", source: "../data", target: "/d" }] },
			},
		};
		const flags = riskFlags(m, dirs);
		// /srv/stacks/news/deploy/data: inside the checkout and /srv, no outside-roots flag
		expect(flags.filter((f) => f.code === "bind_outside_roots")).toEqual([]);
	});
});

describe("RB3 I1: the state volume, the releases and every folder neo.env can move", () => {
	test("/srv/neo-state and /opt/neo are refused with everything below them, a bind mount of them is refused by the compose rule", () => {
		for (const p of [
			"/srv/neo-state",
			"/srv/neo-state/binds/var/lib/neo",
			"/srv/neo-state/binds/root",
			"/opt/neo",
			"/opt/neo/releases/abc",
		])
			expect(isRefusedPath(p), p).toBe(true);
		expect(isRefusedPath("/srv/neo-statement")).toBe(false);
		const issues = refusedPaths(
			{
				services: {
					a: {
						image: "busybox",
						volumes: [
							{
								type: "bind",
								source: "/srv/neo-state/binds/var/lib/neo",
								target: "/x",
								read_only: true,
							},
						],
					},
				},
			} as unknown as ComposeModel,
			"/srv/stacks/a",
		);
		expect(issues.some((i) => i.code === "refused-path")).toBe(true);
	});

	test("every folder of neo.env is refused where it is moved to (notes, assistant, drop, wallpaper, icons, token files)", () => {
		const keys = [
			"NEO_NOTES_DIR",
			"NEO_ASSISTANT_DIR",
			"NEO_DROP_DIR",
			"NEO_WALLPAPER_DIR",
			"NEO_ICONS_DIR",
			"NEO_GATEWAY_TOKEN_FILE",
			"NEO_CLOUDFLARED_TOKEN_FILE",
		] as const;
		const before = keys.map((k) => process.env[k]);
		process.env.NEO_NOTES_DIR = "/srv/x/notes";
		process.env.NEO_ASSISTANT_DIR = "/srv/x/assistant";
		process.env.NEO_DROP_DIR = "/srv/x/drop";
		process.env.NEO_WALLPAPER_DIR = "/srv/x/wall";
		process.env.NEO_ICONS_DIR = "/srv/x/icons";
		process.env.NEO_GATEWAY_TOKEN_FILE = "/srv/x/gw/token";
		process.env.NEO_CLOUDFLARED_TOKEN_FILE = "/srv/x/cf/token";
		try {
			for (const p of [
				"/srv/x/notes",
				"/srv/x/assistant/a",
				"/srv/x/drop/files",
				"/srv/x/wall",
				"/srv/x/icons",
				"/srv/x/gw",
				"/srv/x/cf/token",
			])
				expect(isRefusedPath(p), p).toBe(true);
			expect(neoFolders()).toEqual(
				expect.arrayContaining(["/srv/x/notes", "/srv/x/gw", "/srv/x/cf"]),
			);
		} finally {
			keys.forEach((k, i) => {
				const v = before[i];
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			});
		}
	});
});
