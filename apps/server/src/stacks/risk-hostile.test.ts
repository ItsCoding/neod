import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComposeModel } from "@neo/host";
import { RISK_MORE, riskDetail } from "@neo/shared";
import { afterAll, describe, expect, test } from "vitest";
import { composeRefs } from "./compose-refs.js";
import {
	footprintOf,
	refusedPaths,
	riskFlags,
	unresolvedExternal,
} from "./risk.js";

// Hostile compose files for the D7/D8 gate (G1 review C-1, I-1 policy part, I-2): each must end as a refusal or a flag.
const DIR = "/srv/stacks/app";
const svc = (s: Record<string, unknown>, top: Record<string, unknown> = {}) =>
	({ services: { app: { image: "x", ...s } }, ...top }) as ComposeModel;
const codes = (m: ComposeModel, dir = DIR) =>
	[...new Set(riskFlags(m, dir).map((f) => f.code))].sort();
const refused = (m: ComposeModel, dir = DIR) =>
	refusedPaths(m, dir).map((i) => `${i.code}`);
const volume = (opts: Record<string, string>, extra = {}) =>
	svc(
		{ volumes: [{ type: "volume", source: "v", target: "/v" }] },
		{ volumes: { v: { driver: "local", driver_opts: opts, ...extra } } },
	);

/** What the files of a stack name, judged without looking whether they are there. */
const refsOf = (read: (path: string) => string | null) =>
	composeRefs({
		composeFile: `${DIR}/compose.yaml`,
		base: DIR,
		projectDir: DIR,
		read,
		refusal: () => null,
	}).issues;

describe("top-level volumes are bind mounts by another name (C-1)", () => {
	test("device /run with o=bind hands out the Docker socket", () => {
		const m = volume({ type: "none", o: "bind", device: "/run" });
		expect(codes(m)).toEqual(["bind_outside_roots", "docker_socket"]);
		expect(riskFlags(m, DIR).every((f) => f.service === "(project)")).toBe(
			true,
		);
	});

	test.each([
		["/var/run", ["bind_outside_roots", "docker_socket"]],
		["/run/docker.sock", ["bind_outside_roots", "docker_socket"]],
		["/home/user", ["bind_outside_roots"]],
		["/opt/data", ["bind_outside_roots"]],
		["/srv/stacks/other", ["bind_outside_roots"]],
		["/srv/data", []],
		["/srv/stacks/app/data", []],
		["/mnt/media", []],
	])("device %s", (device, expected) => {
		expect(codes(volume({ type: "none", o: "bind", device }))).toEqual(
			expected,
		);
	});

	test.each([
		["o: rbind", { type: "none", o: "rbind", device: "/run" }],
		["o: bind,ro", { type: "none", o: "bind,ro", device: "/run" }],
		["o: BIND upper case", { type: "none", o: "BIND", device: "/run" }],
		["no type, o: bind", { o: "bind", device: "/run" }],
		["type: bind", { type: "bind", device: "/run" }],
		["a path with ..", { type: "none", o: "bind", device: "/srv/../run" }],
	])("%s is judged as a bind", (_name, opts) => {
		expect(codes(volume(opts))).toContain("docker_socket");
	});

	test("refused host paths stay refused through a volume device, absolute or with ..", () => {
		for (const device of [
			"/etc",
			"/etc/cron.d",
			"/usr",
			"/dev",
			"/var/lib/neo",
			"/",
			"/srv/../etc",
			"/boot",
		])
			expect(
				refused(volume({ type: "none", o: "bind", device })),
				device,
			).toEqual(["refused-path"]);
	});

	test("a block device as a filesystem is refused, a network share and an overlay are flagged", () => {
		expect(refused(volume({ type: "ext4", device: "/dev/sda1" }))).toEqual([
			"refused-path",
		]);
		expect(
			codes(volume({ type: "nfs", o: "addr=10.0.0.5,rw", device: ":/export" })),
		).toEqual(["volume_mount"]);
		expect(
			codes(volume({ type: "cifs", o: "username=x", device: "//nas/share" })),
		).toEqual(["volume_mount"]);
		const overlay = volume({
			type: "overlay",
			device: "overlay",
			o: "lowerdir=/var/lib/neo,upperdir=/srv/u,workdir=/srv/w",
		});
		expect(codes(overlay)).toContain("volume_mount");
		expect(refused(overlay)).toEqual(["refused-path"]);
	});

	test("a volume driver other than local is flagged and its paths are judged", () => {
		const m = svc(
			{},
			{
				volumes: {
					v: {
						driver: "local-persist",
						driver_opts: { mountpoint: "/var/lib/neo" },
					},
				},
			},
		);
		expect(codes(m)).toContain("volume_mount");
		expect(refused(m)).toEqual(["refused-path"]);
	});

	test("tmpfs, a plain named volume and an external volume are clean", () => {
		expect(
			codes(volume({ type: "tmpfs", device: "tmpfs", o: "size=100m" })),
		).toEqual([]);
		expect(codes(svc({}, { volumes: { v: {} } }))).toEqual([]);
		expect(
			codes(svc({}, { volumes: { v: { external: true, name: "other" } } })),
		).toEqual([]);
	});

	test("a device with a symlink inside the project that points at /run counts as /run", () => {
		const base = mkdtempSync(join(tmpdir(), "neo-risk-"));
		cleanup.push(base);
		const project = join(base, "stacks", "app");
		mkdirSync(project, { recursive: true });
		symlinkSync("/run", join(project, "sock"));
		const m = volume({
			type: "none",
			o: "bind",
			device: join(project, "sock"),
		});
		expect(codes(m, project)).toContain("docker_socket");
		const bind = svc({
			volumes: [{ type: "bind", source: join(project, "sock"), target: "/x" }],
		});
		expect(codes(bind, project)).toContain("docker_socket");
		expect(codes(bind, project)).toContain("bind_outside_roots");
	});

	test("a path that still holds a variable cannot be judged and is flagged", () => {
		const m = svc({
			volumes: [{ type: "bind", source: "/srv/${DATA}", target: "/d" }],
		});
		const flags = riskFlags(m, DIR);
		expect(
			flags.some(
				(f) =>
					f.code === "bind_outside_roots" && f.message.includes("variable"),
			),
		).toBe(true);
	});
});

describe("service mounts", () => {
	test("short syntax binds are judged like long ones", () => {
		expect(codes(svc({ volumes: ["/run:/hostrun"] }))).toEqual([
			"bind_outside_roots",
			"docker_socket",
		]);
		expect(refused(svc({ volumes: ["/etc:/e"] }))).toEqual(["refused-path"]);
		expect(codes(svc({ volumes: ["data:/d"] }))).toEqual([]);
	});

	test("the docker socket is found anywhere in a path", () => {
		expect(
			codes(
				svc({
					volumes: [
						{ type: "bind", source: "/srv/x/docker.sock", target: "/s" },
					],
				}),
			),
		).toContain("docker_socket");
		expect(
			codes(
				svc({
					volumes: [
						{
							type: "bind",
							source: "/opt/containerd/containerd.sock",
							target: "/s",
						},
					],
				}),
			),
		).toContain("docker_socket");
	});

	test("the folders that hold other stacks and shares are refused as a whole, not their children", () => {
		for (const source of ["/srv", "/srv/stacks", "/mnt", "/mnt/neo"])
			expect(
				refused(svc({ volumes: [{ type: "bind", source, target: "/s" }] })),
				source,
			).toEqual(["refused-path"]);
		expect(
			refused(
				svc({
					volumes: [{ type: "bind", source: "/mnt/media", target: "/s" }],
				}),
			),
		).toEqual([]);
	});

	test("a read-only /etc/localtime is fine (not flagged either), a writable one is refused", () => {
		const ro = svc({
			volumes: [
				{
					type: "bind",
					source: "/etc/localtime",
					target: "/etc/localtime",
					read_only: true,
				},
			],
		});
		expect(refused(ro)).toEqual([]);
		expect(codes(ro)).toEqual([]);
		const rw = svc({
			volumes: [{ type: "bind", source: "/etc/localtime", target: "/x" }],
		});
		expect(refused(rw)).toEqual(["refused-path"]);
		const sneaky = svc({
			volumes: [
				{
					type: "bind",
					source: "/etc/localtime/../shadow",
					target: "/x",
					read_only: true,
				},
			],
		});
		expect(refused(sneaky)).toEqual(["refused-path"]);
	});

	test("an unknown mount type is flagged", () => {
		expect(
			codes(svc({ volumes: [{ type: "cluster", source: "x", target: "/c" }] })),
		).toEqual(["unreviewed_option"]);
	});
});

describe("other keys that give host power (I-2)", () => {
	test.each([
		["device_cgroup_rules", { device_cgroup_rules: ["b *:* rmw"] }, "devices"],
		["gpus", { gpus: "all" }, "devices"],
		[
			"deploy device reservation",
			{
				deploy: {
					resources: {
						reservations: { devices: [{ driver: "nvidia", count: 1 }] },
					},
				},
			},
			"devices",
		],
		[
			"systempaths=unconfined",
			{ security_opt: ["systempaths=unconfined"] },
			"security_opt_unconfined",
		],
		[
			"seccomp=unconfined",
			{ security_opt: ["seccomp:unconfined"] },
			"security_opt_unconfined",
		],
		[
			"apparmor=unconfined",
			{ security_opt: ["apparmor=unconfined"] },
			"security_opt_unconfined",
		],
		[
			"label=disable",
			{ security_opt: ["label=disable"] },
			"security_opt_unconfined",
		],
		[
			"a custom seccomp profile",
			{ security_opt: ["seccomp=/srv/p.json"] },
			"security_opt_unconfined",
		],
		[
			"volumes_from a container",
			{ volumes_from: ["container:portainer"] },
			"shares_namespace",
		],
		[
			"volumes_from an unknown name",
			{ volumes_from: ["somebody"] },
			"shares_namespace",
		],
		[
			"network_mode container:",
			{ network_mode: "container:vpn" },
			"shares_namespace",
		],
		[
			"network_mode service: of another project",
			{ network_mode: "service:gluetun" },
			"shares_namespace",
		],
		[
			"network_mode: a network name",
			{ network_mode: "neo-proxy" },
			"shares_namespace",
		],
		["pid container:", { pid: "container:x" }, "shares_namespace"],
		["ipc container:", { ipc: "container:x" }, "shares_namespace"],
		["cgroup: host", { cgroup: "host" }, "shares_namespace"],
		["uts: host", { uts: "host" }, "shares_namespace"],
		["use_api_socket", { use_api_socket: true }, "docker_socket"],
		[
			"a lifecycle hook with privileged",
			{ post_start: [{ command: "x", privileged: true }] },
			"privileged",
		],
		["privileged as a string", { privileged: "true" }, "privileged"],
		[
			"a build with privileged",
			{ build: { context: "/srv/stacks/app", privileged: true } },
			"privileged",
		],
		[
			"a build on the host network",
			{ build: { context: "/srv/stacks/app", network: "host" } },
			"network_mode_host",
		],
		[
			"a build entitlement",
			{
				build: {
					context: "/srv/stacks/app",
					entitlements: ["security.insecure"],
				},
			},
			"privileged",
		],
		["a custom runtime", { runtime: "nvidia" }, "unreviewed_option"],
		[
			"a key neod does not know",
			{ some_future_key: true },
			"unreviewed_option",
		],
		["a provider service", { provider: { type: "x" } }, "unreviewed_option"],
		[
			"an unknown build key",
			{ build: { context: "/srv/stacks/app", future: 1 } },
			"unreviewed_option",
		],
	])("%s is flagged %s", (_name, extra, code) => {
		expect(codes(svc(extra as Record<string, unknown>))).toContain(code);
	});

	test("known harmless keys and x- extensions are not flagged", () => {
		const m = svc({
			"x-note": "hello",
			restart: "always",
			healthcheck: { test: ["CMD", "true"] },
			security_opt: ["no-new-privileges:true"],
			network_mode: "service:app",
			runtime: "runc",
			volumes_from: ["app"],
			environment: { A: "1" },
		});
		expect(codes(m)).toEqual([]);
	});

	test("service network_mode service: of this project is fine", () => {
		const m: ComposeModel = {
			services: {
				a: { image: "x" },
				b: { image: "x", network_mode: "service:a" },
			},
		};
		expect(codes(m)).toEqual([]);
	});

	test("build.additional_contexts into neod's state is refused, elsewhere outside the project flagged", () => {
		const secret = svc({
			build: {
				context: "/srv/stacks/app",
				additional_contexts: { k: "/var/lib/neo" },
			},
		});
		expect(refused(secret)).toEqual(["refused-path"]);
		const other = svc({
			build: {
				context: "/srv/stacks/app",
				additional_contexts: { k: "/opt/stuff" },
			},
		});
		expect(refused(other)).toEqual([]);
		expect(codes(other)).toEqual(["bind_outside_roots"]);
		const remote = svc({
			build: {
				context: "/srv/stacks/app",
				additional_contexts: {
					k: "docker-image://alpine",
					g: "https://example.com/x.git",
				},
			},
		});
		expect(codes(remote)).toEqual([]);
		const list = svc({
			build: {
				context: "/srv/stacks/app",
				additional_contexts: ["k=/var/lib/neo"],
			},
		});
		expect(refused(list)).toEqual(["refused-path"]);
	});

	test("a build context or Dockerfile outside the project is judged", () => {
		expect(
			refused(
				svc({
					build: {
						context: "/srv/stacks/app",
						dockerfile: "../../../../etc/passwd",
					},
				}),
			),
		).toEqual(["refused-path"]);
		expect(
			refused(
				svc({
					build: {
						context: "/srv/stacks/app",
						dockerfile: "/var/lib/neo/Dockerfile",
					},
				}),
			),
		).toEqual(["refused-path"]);
		expect(codes(svc({ build: { context: "/opt/ctx" } }))).toEqual([
			"bind_outside_roots",
		]);
		expect(
			codes(
				svc({
					build: { context: "/srv/stacks/app/sub", dockerfile: "Dockerfile" },
				}),
			),
		).toEqual([]);
		expect(
			codes(svc({ build: { context: "https://github.com/x/y.git" } })),
		).toEqual([]);
		expect(
			codes(svc({ build: { context: "git@github.com:x/y.git" } })),
		).toEqual([]);
	});

	test("the approval reads an entry as the builder reads it", () => {
		for (const build of [
			{ cache_to: ["type=local,Dest=/var/lib/neo/cache"] },
			{ cache_to: ['type=local,"dest=/var/lib/neo/cache"'] },
			{ cache_to: ["type=local,dest=a/../../../../var/lib/neo/cache"] },
			{ ssh: ["k=/srv/stacks/app/id,/var/lib/neo/id"] },
		])
			expect(
				refused(svc({ build: { context: "/srv/stacks/app", ...build } })),
				JSON.stringify(build),
			).toEqual(["refused-path"]);
	});

	test("build ssh key paths and local build caches are judged", () => {
		expect(
			refused(
				svc({
					build: {
						context: "/srv/stacks/app",
						ssh: ["default", "k=/var/lib/neo/id"],
					},
				}),
			),
		).toEqual(["refused-path"]);
		expect(
			refused(
				svc({
					build: {
						context: "/srv/stacks/app",
						cache_to: ["type=local,dest=/var/lib/neo/cache"],
					},
				}),
			),
		).toEqual(["refused-path"]);
		expect(
			codes(
				svc({
					build: {
						context: "/srv/stacks/app",
						cache_from: ["type=local,src=/opt/cache"],
					},
				}),
			),
		).toEqual(["bind_outside_roots"]);
	});

	test("secrets and configs files outside the project are flagged, in neod's state refused", () => {
		const outside = svc({}, { secrets: { s: { file: "/opt/x/secret" } } });
		expect(codes(outside)).toEqual(["bind_outside_roots"]);
		const neo = svc(
			{},
			{ configs: { c: { file: "/var/lib/neo/secret.key" } } },
		);
		expect(refused(neo)).toEqual(["refused-path"]);
	});

	test("label_file must stay inside the project", () => {
		expect(refused(svc({ label_file: ["/srv/other/labels"] }))).toEqual([
			"env-file",
		]);
		expect(refused(svc({ label_file: ["/var/lib/neo/x"] }))).toEqual([
			"refused-path",
		]);
	});

	test("an unknown top-level key is flagged", () => {
		const m = {
			services: { app: { image: "x" } },
			mystery: {},
		} as unknown as ComposeModel;
		expect(codes(m)).toEqual(["unreviewed_option"]);
	});
});

describe("networks (I-1 policy)", () => {
	const net = (
		networks: Record<string, unknown>,
		service: Record<string, unknown> = {},
	) => svc(service, { networks });

	test("neo-proxy cannot be declared, joined or aliased by a user stack", () => {
		expect(refused(net({ "neo-proxy": { external: true } }))).toEqual([
			"network-policy",
		]);
		expect(refused(net({ p: { external: true, name: "neo-proxy" } }))).toEqual([
			"network-policy",
		]);
		expect(
			refused(
				net(
					{ default: {} },
					{ networks: { "neo-proxy": { ipv4_address: "172.30.1.7" } } },
				),
			),
		).toEqual(expect.arrayContaining(["network-policy"]));
		expect(refused(net({ default: {} }, { networks: ["neo-proxy"] }))).toEqual([
			"network-policy",
		]);
	});

	test("a fixed address in the proxy or LAN pool is refused, anywhere", () => {
		expect(
			refused(
				net({ n: {} }, { networks: { n: { ipv4_address: "172.30.1.1" } } }),
			),
		).toEqual(["network-policy"]);
		expect(
			refused(
				net({ n: {} }, { networks: { n: { ipv4_address: "172.29.9.9" } } }),
			),
		).toEqual(["network-policy"]);
		expect(
			refused(
				net({ n: {} }, { networks: { n: { ipv4_address: "10.9.0.5" } } }),
			),
		).toEqual([]);
	});

	test("a subnet in a range neod hands out is refused, one outside every pool is flagged", () => {
		const ipam = (subnet: string) =>
			net({ n: { ipam: { config: [{ subnet }] } } });
		expect(refused(ipam("172.29.200.0/24"))).toEqual(["network-policy"]);
		expect(refused(ipam("172.30.5.0/24"))).toEqual(["network-policy"]);
		expect(refused(ipam("10.99.0.0/24"))).toEqual([]);
		expect(codes(ipam("10.99.0.0/24"))).toEqual(["network_driver"]);
		expect(codes(ipam("172.21.5.0/24"))).toEqual([]);
		expect(codes(ipam("fd00:1::/64"))).toEqual(["network_driver"]);
	});

	test("IPv6, other drivers and driver options are flagged", () => {
		expect(codes(net({ n: { enable_ipv6: true } }))).toEqual([
			"network_driver",
		]);
		expect(
			codes(net({ n: { driver: "macvlan", driver_opts: { parent: "eth0" } } })),
		).toEqual(["network_driver"]);
		expect(
			codes(
				net({
					n: { driver_opts: { "com.docker.network.bridge.name": "docker0" } },
				}),
			),
		).toEqual(["network_driver"]);
		expect(
			codes(
				net({
					n: { driver_opts: { "com.docker.network.driver.mtu": "1400" } },
				}),
			),
		).toEqual([]);
		expect(codes(net({ n: { external: true, name: "host" } }))).toEqual([
			"network_mode_host",
		]);
		expect(codes(net({ default: { name: "app_default", ipam: {} } }))).toEqual(
			[],
		);
	});

	test("the policy takes the installer's pools", () => {
		const m = svc(
			{},
			{ networks: { n: { ipam: { config: [{ subnet: "10.50.1.0/24" }] } } } },
		);
		const policy = {
			projectsRoot: "/srv/stacks",
			pools: {
				default: "10.50.0.0/16",
				proxy: "10.60.0.0/16",
				lan: "10.70.0.0/16",
			},
		};
		expect(riskFlags(m, DIR, policy)).toEqual([]);
		const bad = svc(
			{},
			{ networks: { n: { ipam: { config: [{ subnet: "10.70.1.0/24" }] } } } },
		);
		expect(
			refusedPaths(bad, DIR, undefined, policy).map((i) => i.code),
		).toEqual(["network-policy"]);
	});
});

describe("a container can swap a bind source for a link between two starts (G1-2 C-3)", () => {
	const bind = (source: string, read_only = false) => ({
		type: "bind",
		source,
		target: "/x",
		read_only,
	});
	const two = (a: unknown[], b: unknown[]) =>
		({
			services: {
				a: { image: "x", volumes: a },
				b: { image: "x", volumes: b },
			},
		}) as ComposeModel;
	const nested = (m: ComposeModel, dir = DIR) =>
		riskFlags(m, dir).filter((f) => f.detail.startsWith("nested:"));

	test("service a writes ./w/x -> /run, service b binds ./w/x: the pair is flagged", () => {
		const m = two([bind(`${DIR}/w`)], [bind(`${DIR}/w/x`)]);
		const flags = nested(m);
		expect(flags).toHaveLength(1);
		expect(flags[0]).toMatchObject({
			code: "bind_outside_roots",
			service: "a",
			detail: writes(`nested:${DIR}/w>${DIR}/w/x`),
		});
	});

	test("the project folder mounted writable next to any other bind is flagged, in one service or two", () => {
		expect(nested(two([bind(DIR)], [bind(`${DIR}/data`)]))).toHaveLength(1);
		expect(nested(two([bind(DIR), bind(`${DIR}/data`)], []))).toHaveLength(1);
	});

	test("a writable mount over a build context or a secrets file is flagged too", () => {
		const m = {
			services: {
				a: { image: "x", volumes: [bind(DIR)] },
				b: { build: { context: `${DIR}/ctx` } },
			},
		} as ComposeModel;
		expect(nested(m)).toHaveLength(1);
		const s = {
			services: { a: { image: "x", volumes: [bind(DIR)] } },
			secrets: { k: { file: `${DIR}/k.txt` } },
		} as unknown as ComposeModel;
		expect(nested(s)).toHaveLength(1);
	});

	test("read-only parents, siblings and the same path twice are not flagged", () => {
		expect(nested(two([bind(`${DIR}/w`, true)], [bind(`${DIR}/w/x`)]))).toEqual(
			[],
		);
		expect(nested(two([bind(`${DIR}/a`)], [bind(`${DIR}/b`)]))).toEqual([]);
		expect(nested(two([bind(`${DIR}/a`)], [bind(`${DIR}/a`)]))).toEqual([]);
		expect(nested(two([bind(DIR)], []))).toEqual([]);
	});

	test("a bind source that is a link inside the project is flagged, a plain folder is not", () => {
		const base = mkdtempSync(join(tmpdir(), "neo-risk-"));
		cleanup.push(base);
		const project = join(base, "stacks", "app");
		mkdirSync(join(project, "real"), { recursive: true });
		symlinkSync(join(project, "real"), join(project, "link"));
		const links = (source: string) =>
			riskFlags(two([bind(source)], []), project).filter((f) =>
				f.detail.startsWith("symlink:"),
			);
		expect(links(join(project, "link"))).toHaveLength(1);
		expect(links(join(project, "link", "deeper"))).toHaveLength(1);
		expect(links(join(project, "real"))).toEqual([]);
	});
});

describe("external networks and volumes are judged by what they are (G1-2 I-5)", () => {
	const net = (
		name: string,
		subnet: string,
		labels: Record<string, string> = {},
		driver = "bridge",
	) => ({
		id: name,
		name,
		driver,
		internal: false,
		subnets: [{ subnet, gateway: null }],
		labels,
		containers: [],
	});
	const vol = (
		name: string,
		options: Record<string, string> = {},
		labels: Record<string, string> = {},
		driver = "local",
	) => ({ name, driver, labels, mountpoint: "", options, createdAt: null });
	const joined = (extra: Record<string, unknown>): ComposeModel =>
		({
			name: "app",
			services: { app: { image: "x", networks: ["n"] } },
			...extra,
		}) as unknown as ComposeModel;
	const external = (name: string) => ({ n: { external: true, name } });
	const errors = (m: ComposeModel, inv: Parameters<typeof refusedPaths>[4]) =>
		refusedPaths(m, DIR, undefined, undefined, inv).map((i) => i.code);

	test("an external network in the LAN or proxy pool is refused, one in the default pool is not", () => {
		const m = joined({ networks: external("lanbr") });
		for (const subnet of ["172.29.4.0/24", "172.30.1.0/24"])
			expect(
				errors(m, { networks: [net("lanbr", subnet)], volumes: [] }),
			).toEqual(["network-policy"]);
		expect(
			errors(m, { networks: [net("lanbr", "172.21.0.0/24")], volumes: [] }),
		).toEqual([]);
	});

	test("an external network that another stack created is refused, the stack's own is not", () => {
		const m = joined({ networks: external("other_default") });
		const labels = { "com.docker.compose.project": "other" };
		expect(
			errors(m, {
				networks: [net("other_default", "172.21.0.0/24", labels)],
				volumes: [],
			}),
		).toEqual(["network-policy"]);
		expect(
			errors(m, {
				networks: [
					net("other_default", "172.21.0.0/24", {
						"com.docker.compose.project": "app",
					}),
				],
				volumes: [],
			}),
		).toEqual([]);
	});

	test("an external macvlan network is flagged like a local one", () => {
		const m = joined({ networks: external("lan") });
		const flags = riskFlags(m, DIR, undefined, {
			networks: [net("lan", "192.168.1.0/24", {}, "macvlan")],
			volumes: [],
		});
		expect(flags.map((f) => f.code)).toContain("network_driver");
	});

	test("without an inventory the model is judged as written", () => {
		const m = joined({ networks: external("lanbr") });
		expect(refusedPaths(m, DIR)).toEqual([]);
	});

	test("an external volume that is a bind of /run is the Docker socket, of /etc is refused", () => {
		const m = svc(
			{ volumes: [{ type: "volume", source: "v", target: "/v" }] },
			{ name: "app", volumes: { v: { external: true } } },
		);
		const inv = (device: string) => ({
			networks: [],
			volumes: [vol("v", { type: "none", o: "bind", device })],
		});
		expect(
			riskFlags(m, DIR, undefined, inv("/run")).map((f) => f.code),
		).toContain("docker_socket");
		expect(errors(m, inv("/etc"))).toEqual(["refused-path"]);
		expect(errors(m, inv("/srv/data"))).toEqual([]);
	});

	test("an external volume with a plugin driver or another stack's label is flagged", () => {
		const m = svc(
			{ volumes: [{ type: "volume", source: "v", target: "/v" }] },
			{ name: "app", volumes: { v: { external: true } } },
		);
		const flags = (v: ReturnType<typeof vol>) =>
			riskFlags(m, DIR, undefined, { networks: [], volumes: [v] }).map(
				(f) => f.code,
			);
		expect(flags(vol("v", {}, {}, "rexray"))).toEqual(["volume_mount"]);
		expect(
			flags(vol("v", {}, { "com.docker.compose.project": "other" })),
		).toEqual(["volume_mount"]);
		expect(flags(vol("v"))).toEqual([]);
	});
});

describe("parents of refused paths and the /etc policy (G1-2 I-7)", () => {
	const mount = (source: string, read_only = false) =>
		svc({ volumes: [{ type: "bind", source, target: "/x", read_only }] });

	test.each([
		"/",
		"/var",
		"/var/lib",
		"/opt",
		"/etc",
		"/srv/../var/lib",
		"/var/./lib",
	])(
		"%s hands out a refused path below it and is refused, read-only too",
		(source) => {
			expect(refused(mount(source)), source).toEqual(["refused-path"]);
			expect(refused(mount(source, true)), source).toEqual(["refused-path"]);
		},
	);

	test("a link to a parent of a refused path is refused through its real path", () => {
		const base = mkdtempSync(join(tmpdir(), "neo-risk-"));
		cleanup.push(base);
		const project = join(base, "stacks", "app");
		mkdirSync(project, { recursive: true });
		symlinkSync("/opt", join(project, "lib"));
		expect(refused(mount(join(project, "lib")), project)).toEqual([
			"refused-path",
		]);
	});

	test("the folders that hold the Docker socket stay a flag, other folders next to refused ones stay free", () => {
		for (const source of ["/run", "/var/run"]) {
			expect(refused(mount(source)), source).toEqual([]);
			expect(codes(mount(source)), source).toContain("docker_socket");
		}
		for (const source of [
			"/opt/data",
			"/var/log",
			"/var/lib/other",
			"/home/user",
		])
			expect(refused(mount(source)), source).toEqual([]);
	});

	test("writable /etc stays refused, whatever the path", () => {
		for (const source of [
			"/etc/letsencrypt",
			"/etc/cron.d",
			"/etc/passwd",
			"/etc/hosts",
		])
			expect(refused(mount(source)), source).toEqual(["refused-path"]);
	});

	test("read-only non-secret /etc is acknowledgeable: flagged, not refused", () => {
		for (const source of [
			"/etc/letsencrypt",
			"/etc/passwd",
			"/etc/nginx/conf.d",
		]) {
			expect(refused(mount(source, true)), source).toEqual([]);
			expect(codes(mount(source, true)), source).toEqual([
				"bind_outside_roots",
			]);
		}
	});

	test("secret parts of /etc are refused even read-only, with ../ and links", () => {
		for (const source of [
			"/etc/shadow",
			"/etc/shadow-",
			"/etc/gshadow",
			"/etc/sudoers.d",
			"/etc/ssh",
			"/etc/ssh/ssh_host_ed25519_key",
			"/etc/neo",
			"/etc/wireguard",
			"/etc/NetworkManager/system-connections",
			"/etc/libvirt/qemu",
			"/etc/docker",
			"/etc/ssl/private",
			"/etc/letsencrypt/../shadow",
			"/srv/../etc/wireguard",
		])
			expect(refused(mount(source, true)), source).toEqual(["refused-path"]);
	});

	test("read-only /etc/hosts, hostname, machine-id and resolv.conf pass without a flag", () => {
		for (const source of [
			"/etc/hosts",
			"/etc/hostname",
			"/etc/machine-id",
			"/etc/resolv.conf",
		]) {
			expect(refused(mount(source, true)), source).toEqual([]);
			expect(codes(mount(source, true)), source).toEqual([]);
		}
	});
});

describe("log drivers connect from the daemon, not the container (G1-2 I-6)", () => {
	const logging = (driver: string, options: Record<string, string> = {}) =>
		svc({ logging: { driver, options } });

	test.each([
		["syslog", { "syslog-address": "udp://192.168.1.9:514" }],
		["gelf", { "gelf-address": "udp://10.0.0.5:12201" }],
		["fluentd", { "fluentd-address": "192.168.1.9:24224" }],
		["splunk", { "splunk-url": "https://192.168.1.9:8088" }],
		["awslogs", {}],
	])("%s is flagged with its address in the detail", (driver, options) => {
		const flags = riskFlags(logging(driver, options), DIR);
		expect(flags.map((f) => f.code)).toEqual(["network_driver"]);
		expect(flags[0]?.detail.startsWith(`logging=${driver}`)).toBe(true);
		const address = Object.values(options)[0];
		if (address) expect(flags[0]?.detail).toContain(address);
	});

	test("the drivers that write on the host, or none, are not flagged", () => {
		for (const driver of ["local", "json-file", "journald", "none"])
			expect(codes(logging(driver, { "max-size": "10m" })), driver).toEqual([]);
		expect(codes(svc({ logging: { options: { "max-size": "1m" } } }))).toEqual(
			[],
		);
	});
});

describe("smaller holes of the second review (G1-2 minors)", () => {
	const mount = (source: string) =>
		svc({ volumes: [{ type: "bind", source, target: "/x" }] });

	test.each([
		"/run/dbus/system_bus_socket",
		"/run/dbus",
		"/run/systemd/private",
		"/run/libvirt",
		"/var/run/tailscale/tailscaled.sock",
		"/run/snapd.socket",
	])("M-d: %s is root on the host, like the Docker socket", (source) => {
		expect(codes(mount(source)), source).toContain("docker_socket");
	});

	test("M-e: an oci-layout:// context is a folder on this host", () => {
		const m = {
			services: {
				app: {
					image: "x",
					build: {
						context: "/srv/stacks/app",
						additional_contexts: { l: "oci-layout:///var/lib/neo/layout" },
					},
				},
			},
		} as unknown as ComposeModel;
		expect(refusedPaths(m, DIR).map((i) => i.code)).toEqual(["refused-path"]);
		const other = {
			services: {
				app: {
					image: "x",
					build: {
						context: "/srv/stacks/app",
						additional_contexts: {
							l: "oci-layout:///home/me/layout",
							u: "https://example.test/x.git",
						},
					},
				},
			},
		} as unknown as ComposeModel;
		expect(codes(other)).toEqual(["bind_outside_roots"]);
	});

	test("M-f: dev.neo labels on services, volumes and networks are flagged", () => {
		const m = svc(
			{ labels: { "dev.neo.stack": "other" } },
			{
				volumes: { v: { labels: ["dev.neo.managed=true"] } },
				networks: { n: { labels: { "dev.neo.nas": "x" } } },
			},
		);
		const flags = riskFlags(m, DIR).filter((f) => f.detail.includes("label:"));
		expect(flags.map((f) => f.detail.split(RISK_MORE)[0]).sort()).toEqual([
			"label:dev.neo.stack",
			"n:label:dev.neo.nas",
			"v:label:dev.neo.managed",
		]);
		expect(codes(svc({ labels: { "com.example": "x" } }))).toEqual([]);
	});

	describe("M-b: include and extends leave the project", () => {
		const files = (map: Record<string, string>) => (path: string) =>
			map[path] ?? null;
		const run = (map: Record<string, string>) =>
			refsOf(files(map)).map((i) => `${i.code}`);

		test("an include of another stack's secrets file as env_file", () => {
			expect(
				run({
					[`${DIR}/compose.yaml`]:
						"include:\n  - path: ./x.yaml\n    env_file: /srv/stacks/other/.env\n",
				}),
			).toEqual(["env-file"]);
		});

		test("an include or extends outside, refused ones, and nested includes", () => {
			expect(
				run({
					[`${DIR}/compose.yaml`]: "include: [../other/c.yaml]\n",
				}),
			).toEqual(["env-file"]);
			expect(
				run({
					[`${DIR}/compose.yaml`]:
						"services:\n  a:\n    extends:\n      file: ../../../var/lib/neo/stacks/abc/override.yaml\n      service: a\n",
				}),
			).toEqual(["refused-path"]);
			// (in full: not one of the forms neod takes)
			expect(
				run({
					[`${DIR}/compose.yaml`]:
						"services:\n  a:\n    extends:\n      file: /var/lib/neo/stacks/abc/override.yaml\n      service: a\n",
				}),
			).toEqual(["env-file"]);
			expect(
				run({
					[`${DIR}/compose.yaml`]: "include:\n  - sub/inc.yaml\n",
					[`${DIR}/sub/inc.yaml`]: "include:\n  - ../../elsewhere.yaml\n",
				}),
			).toEqual(["env-file"]);
		});

		test("paths inside the project and a plain file are fine", () => {
			expect(
				run({
					[`${DIR}/compose.yaml`]:
						"include:\n  - path: [a.yaml, sub/b.yaml]\n    env_file: ./.env\nservices:\n  s:\n    image: x\n    extends:\n      file: a.yaml\n      service: s\n",
				}),
			).toEqual([]);
			expect(run({})).toEqual([]);
		});
	});
});

describe("volumes that are binds hold paths too (G1-3 C-4)", () => {
	const bindVolume = (device: string, extra: Record<string, unknown> = {}) => ({
		driver: "local",
		driver_opts: { type: "none", o: "bind", device },
		...extra,
	});
	const model = (
		volumes: unknown[],
		other: unknown[],
		top: Record<string, unknown>,
	) =>
		({
			services: {
				a: { image: "x", volumes },
				b: { image: "x", volumes: other },
			},
			volumes: top,
		}) as unknown as ComposeModel;
	const bindSrc = (source: string) => ({ type: "bind", source, target: "/x" });
	const vol = (source: string, extra: Record<string, unknown> = {}) => ({
		type: "volume",
		source,
		target: "/v",
		...extra,
	});
	const nested = (m: ComposeModel) =>
		riskFlags(m, DIR).filter((f) => f.detail.startsWith("nested:"));

	test("a bind-type volume mounted writable over another service's bind source is flagged", () => {
		const m = model([vol("w")], [bindSrc(`${DIR}/w/x`)], {
			w: bindVolume(`${DIR}/w`),
		});
		const flags = nested(m);
		expect(flags).toHaveLength(1);
		expect(flags[0]).toMatchObject({
			service: "a",
			detail: writes(`nested:${DIR}/w>${DIR}/w/x`),
		});
	});

	test("short syntax, read-only mounts and volumes nobody mounts do not count; ro on one service does not hide the other", () => {
		const top = { w: bindVolume(`${DIR}/w`) };
		expect(
			nested(
				model([vol("w", { read_only: true })], [bindSrc(`${DIR}/w/x`)], top),
			),
		).toEqual([]);
		expect(
			nested({
				services: {
					a: { image: "x", volumes: ["w:/v:ro"] },
					b: { image: "x", volumes: [`${DIR}/w/x:/x`] },
				},
				volumes: top,
			} as unknown as ComposeModel),
		).toEqual([]);
		expect(nested(model([], [bindSrc(`${DIR}/w/x`)], top))).toEqual([]);
		expect(
			nested({
				services: {
					a: { image: "x", volumes: ["w:/v"] },
					b: { image: "x", volumes: [`${DIR}/w/x:/x`] },
				},
				volumes: top,
			} as unknown as ComposeModel),
		).toHaveLength(1);
	});

	test("subpath narrows the writable folder", () => {
		const top = { w: bindVolume(`${DIR}/w`) };
		expect(
			nested(
				model(
					[vol("w", { volume: { subpath: "sub" } })],
					[bindSrc(`${DIR}/w/x`)],
					top,
				),
			),
		).toEqual([]);
		expect(
			nested(
				model(
					[vol("w", { volume: { subpath: "x" } })],
					[bindSrc(`${DIR}/w/x/deep`)],
					top,
				),
			),
		).toHaveLength(1);
	});

	test("the inner path can be the device of another volume", () => {
		const m = model([vol("outer")], [vol("inner")], {
			outer: bindVolume(`${DIR}/data`),
			inner: bindVolume(`${DIR}/data/in`),
		});
		expect(nested(m)).toHaveLength(1);
	});

	test("an external volume that is a bind on the host counts as its device", () => {
		const m = model([vol("ext")], [bindSrc(`${DIR}/w/x`)], {
			ext: { external: true, name: "host-w" },
		});
		const inventory = {
			networks: [],
			volumes: [
				{
					name: "host-w",
					driver: "local",
					labels: {},
					mountpoint: "",
					options: { type: "none", o: "bind", device: `${DIR}/w` },
					createdAt: null,
				},
			],
		};
		expect(
			riskFlags(m, DIR, undefined, inventory).filter((f) =>
				f.detail.startsWith("nested:"),
			),
		).toHaveLength(1);
		// without the inventory nothing is known about it
		expect(nested(m)).toEqual([]);
	});
});

describe("what is deployed holds paths too (G1-3 I-9)", () => {
	const other = (volumes: unknown[]) =>
		({
			services: { x: { image: "x", volumes } },
		}) as unknown as ComposeModel;
	const mine = (source: string, read_only = false) =>
		svc({ volumes: [{ type: "bind", source, target: "/x", read_only }] });
	const cross = (m: ComposeModel, others: ReturnType<typeof footprintOf>[]) =>
		riskFlags(m, DIR, undefined, undefined, others).filter((f) =>
			f.detail.startsWith("cross:"),
		);

	test("a new bind inside another stack's writable folder is flagged", () => {
		const fp = footprintOf(
			"the stack holder",
			other([{ type: "bind", source: "/srv/shared", target: "/w" }]),
			"/srv/stacks/holder",
		);
		const flags = cross(mine("/srv/shared/x"), [fp]);
		expect(flags).toHaveLength(1);
		expect(flags[0]?.detail).toBe(
			writes("cross:the stack holder:/srv/shared>/srv/shared/x"),
		);
	});

	test("a new writable folder over a path another stack uses is flagged", () => {
		const fp = footprintOf(
			"the stack user",
			other([{ type: "bind", source: "/srv/shared/x", target: "/x" }]),
			"/srv/stacks/user",
		);
		expect(cross(mine("/srv/shared"), [fp])).toHaveLength(1);
		expect(cross(mine("/srv/shared", true), [fp])).toEqual([]);
	});

	test("read-only holders and unrelated paths are not flagged", () => {
		const ro = footprintOf(
			"the stack holder",
			other([
				{ type: "bind", source: "/srv/shared", target: "/w", read_only: true },
			]),
			"/srv/stacks/holder",
		);
		expect(cross(mine("/srv/shared/x"), [ro])).toEqual([]);
		const unrelated = footprintOf(
			"the stack holder",
			other([{ type: "bind", source: "/srv/elsewhere", target: "/w" }]),
			"/srv/stacks/holder",
		);
		expect(cross(mine("/srv/shared/x"), [unrelated])).toEqual([]);
	});

	test("the deployed revision of the same stack: a writable parent the new model dropped is flagged, one it keeps is judged in the model", () => {
		const old = footprintOf(
			"the deployed revision of this stack",
			other([{ type: "bind", source: "/srv/shared", target: "/w" }]),
			DIR,
			true,
		);
		expect(cross(mine("/srv/shared/x"), [old])).toHaveLength(1);
		const both = svc({
			volumes: [
				{ type: "bind", source: "/srv/shared", target: "/w" },
				{ type: "bind", source: "/srv/shared/x", target: "/x" },
			],
		});
		expect(cross(both, [old])).toEqual([]);
	});
});

describe("smaller holes of the third review (G1-3 minors)", () => {
	test("M-4: an external network or volume that is missing, or that exists twice, is reported", () => {
		const m = {
			name: "app",
			services: { app: { image: "x" } },
			networks: {
				n: { external: true, name: "gone" },
				d: { external: true, name: "twice" },
			},
			volumes: { v: { external: true, name: "novol" } },
		} as unknown as ComposeModel;
		const net = (name: string) => ({
			id: name + Math.random(),
			name,
			driver: "bridge",
			internal: false,
			subnets: [],
			labels: {},
			containers: [],
		});
		expect(unresolvedExternal(m, undefined)).toEqual([]);
		expect(
			unresolvedExternal(m, {
				networks: [net("twice"), net("twice")],
				volumes: [],
			}),
		).toEqual([
			"the external network gone does not exist on this host",
			"there is more than one network named twice on this host",
			"the external volume novol does not exist on this host",
		]);
	});

	test("M-5: more secret parts of /etc are refused even read-only", () => {
		for (const source of [
			"/etc/wpa_supplicant",
			"/etc/wpa_supplicant/wpa_supplicant.conf",
			"/etc/netplan",
			"/etc/krb5.keytab",
			"/etc/ipsec.secrets",
			"/etc/security/opasswd",
			"/etc/cloudflared",
		])
			expect(
				refused(
					svc({
						volumes: [{ type: "bind", source, target: "/x", read_only: true }],
					}),
				),
				source,
			).toEqual(["refused-path"]);
	});

	test("M-6: an include path that holds a variable is refused, not skipped", () => {
		const run = (text: string) =>
			refsOf((p) => (p === `${DIR}/compose.yaml` ? text : null)).map(
				(i) => `${i.code}`,
			);
		expect(run("include:\n  - ${WHERE}/x.yaml\n")).toEqual(["env-file"]);
		expect(
			run(
				"services:\n  a:\n    extends:\n      file: ${F}\n      service: a\n",
			),
		).toEqual(["env-file"]);
	});
});

describe("the owner's panel mounts are paths nobody may swap (G1-4 I-12)", () => {
	const bind = (source: string, read_only = false) => ({
		type: "bind",
		source,
		target: "/m",
		read_only,
	});
	const nestedFlags = (
		m: ComposeModel,
		panel: { service: string; source: string; readOnly: boolean }[],
	) =>
		riskFlags(m, DIR, undefined, undefined, [], panel).filter((f) =>
			f.detail.startsWith("nested:"),
		);

	test("a writable bind of the folder that holds a panel mount's source is flagged", () => {
		const m = svc({ volumes: [bind("/srv/media")] });
		const flags = nestedFlags(m, [
			{ service: "app", source: "/srv/media/library", readOnly: false },
		]);
		expect(flags).toHaveLength(1);
		expect(flags[0]?.detail).toBe(
			writes("nested:/srv/media>/srv/media/library"),
		);
		// without the panel mount the same file raises nothing
		expect(nestedFlags(m, [])).toEqual([]);
	});

	test("also when the panel mount is read-only, and for a NAS folder", () => {
		const m = svc({ volumes: [bind("/mnt/neo/share")] });
		expect(
			nestedFlags(m, [
				{ service: "app", source: "/mnt/neo/share/movies", readOnly: true },
			]),
		).toHaveLength(1);
	});

	test("a writable panel mount over a path the compose file binds is flagged, a read-only one is not", () => {
		const m = svc({ volumes: [bind("/srv/media/x")] });
		expect(
			nestedFlags(m, [
				{ service: "app", source: "/srv/media", readOnly: false },
			]),
		).toHaveLength(1);
		expect(
			nestedFlags(m, [
				{ service: "app", source: "/srv/media", readOnly: true },
			]),
		).toEqual([]);
	});

	test("unrelated folders and the same folder are not flagged", () => {
		const m = svc({ volumes: [bind("/srv/media")] });
		expect(
			nestedFlags(m, [
				{ service: "app", source: "/srv/media", readOnly: false },
				{ service: "app", source: "/srv/other", readOnly: false },
			]),
		).toEqual([]);
	});

	test("an overlay volume's upperdir is a writable folder", () => {
		const m = {
			services: {
				app: {
					image: "x",
					volumes: [
						{ type: "volume", source: "ov", target: "/o" },
						bind("/srv/up/deeper"),
					],
				},
			},
			volumes: {
				ov: {
					driver: "local",
					driver_opts: {
						type: "overlay",
						o: "lowerdir=/srv/low,upperdir=/srv/up,workdir=/srv/work",
						device: "overlay",
					},
				},
			},
		} as unknown as ComposeModel;
		expect(
			riskFlags(m, DIR).filter(
				(f) => f.detail === writes("nested:/srv/up>/srv/up/deeper"),
			),
		).toHaveLength(1);
	});

	test("a panel source that is a link inside a writable parent is flagged whatever it points to", () => {
		const base = realpathSync(mkdtempSync(join(tmpdir(), "neo-risk-")));
		cleanup.push(base);
		const media = join(base, "media");
		mkdirSync(media, { recursive: true });
		symlinkSync("/opt", join(media, "library"));
		const flags = nestedFlags(svc({ volumes: [bind(media)] }), [
			{ service: "app", source: join(media, "library"), readOnly: false },
		]);
		expect(flags.map((f) => f.detail)).toContain(
			writes(`nested:${media}>${join(media, "library")}`),
		);
	});

	test("another stack's panel mounts count in its footprint", () => {
		const fp = footprintOf(
			"the stack holder",
			{ services: { x: { image: "x" } } } as unknown as ComposeModel,
			"/srv/stacks/holder",
			false,
			[{ service: "x", source: "/srv/media/library", readOnly: false }],
		);
		expect(fp.writable).toEqual(["/srv/media/library"]);
		const flags = riskFlags(
			svc({ volumes: [bind("/srv/media/library/in")] }),
			DIR,
			undefined,
			undefined,
			[fp],
		).filter((f) => f.detail.startsWith("cross:"));
		expect(flags).toHaveLength(1);
	});
});

/** The detail of a finding about a path a service can write to. */
function writes(value: string): string {
	return riskDetail(value, { level: "write" });
}

const cleanup: string[] = [];
afterAll(() => {
	for (const d of cleanup) rmSync(d, { recursive: true, force: true });
});
