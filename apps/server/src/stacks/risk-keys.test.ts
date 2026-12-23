import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComposeModel, NetworkRecord, VolumeRecord } from "@neo/host";
import { riskValueText } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { analyzeCompose } from "./analyze.js";
import {
	type ExternalInventory,
	inStackFolder,
	newRisks,
	refusedPaths,
	riskFlags,
	riskKey,
} from "./risk.js";

// What a risk key records: a setting that was allowed and then gets stronger under the same code, service and value is
// something new and needs its own approval. A weaker one stays allowed.

const DIR = "/srv/stacks/demo";
type Obj = Record<string, unknown>;

const model = (services: Obj, top: Obj = {}): ComposeModel =>
	({ name: "demo", services, ...top }) as unknown as ComposeModel;
const svc = (over: Obj = {}) => ({ image: "busybox:1.36", ...over });
const bind = (source: string, over: Obj = {}) => ({
	type: "bind",
	source,
	target: "/data",
	...over,
});

const keys = (
	m: ComposeModel,
	existing?: ExternalInventory,
	dir: string = DIR,
): string[] => riskFlags(m, dir, undefined, existing).map(riskKey);

/** What `after` asks for that `before` (allowed) does not cover. */
const added = (
	before: ComposeModel,
	after: ComposeModel,
	existing?: { before?: ExternalInventory; after?: ExternalInventory },
): string[] =>
	newRisks(keys(after, existing?.after), keys(before, existing?.before));

const shown = (list: string[]): string[] => list.map(riskValueText);

/** `before` to `after` asks again; the way back asks for nothing. */
function stronger(before: ComposeModel, after: ComposeModel): string[] {
	const out = added(before, after);
	expect(out).not.toEqual([]);
	expect(added(before, before)).toEqual([]);
	return shown(out);
}

describe("a folder of the host", () => {
	const ro = model({
		web: svc({ volumes: [bind("/opt/tapes", { read_only: true })] }),
	});
	const rw = model({ web: svc({ volumes: [bind("/opt/tapes")] }) });

	test("that was read-only and becomes writable is new; the way back is not", () => {
		expect(stronger(ro, rw)).toEqual(["/opt/tapes (can write)"]);
		expect(added(rw, ro)).toEqual([]);
	});

	test("that was read while building and is now mounted is new", () => {
		const built = model({ web: svc({ build: { context: "/opt/tapes" } }) });
		const mounted = model({
			web: svc({
				build: { context: "/opt/tapes" },
				volumes: [bind("/opt/tapes", { read_only: true })],
			}),
		});
		expect(stronger(built, mounted)).toEqual(["/opt/tapes (read only)"]);
		expect(added(mounted, built)).toEqual([]);
	});

	test("with another source is new", () => {
		const other = model({ web: svc({ volumes: [bind("/opt/other")] }) });
		expect(stronger(rw, other)).toEqual(["/opt/other (can write)"]);
	});

	test("that a second service gets through volumes_from is new for that service", () => {
		const taken = model({
			web: svc({ volumes: [bind("/opt/tapes")] }),
			helper: svc({ volumes_from: ["web"] }),
		});
		expect(added(rw, taken)).toEqual([
			expect.stringContaining("bind_outside_roots|helper|/opt/tapes"),
		]);
		// taken read-only: still the helper's own setting, and weaker than what it may then have
		const takenRo = model({
			web: svc({ volumes: [bind("/opt/tapes")] }),
			helper: svc({ volumes_from: ["web:ro"] }),
		});
		expect(shown(added(rw, takenRo))).toEqual(["/opt/tapes (read only)"]);
		expect(added(taken, takenRo)).toEqual([]);
		expect(added(takenRo, taken)).not.toEqual([]);
	});

	test("that holds the Docker socket is new for a service that takes it over", () => {
		const one = model({ proxy: svc({ volumes: [bind("/run/docker.sock")] }) });
		const two = model({
			proxy: svc({ volumes: [bind("/run/docker.sock")] }),
			evil: svc({ volumes_from: ["proxy"] }),
		});
		expect(
			added(one, two)
				.map((k) => k.split("|").slice(0, 2).join(" "))
				.sort(),
		).toEqual(["bind_outside_roots evil", "docker_socket evil"]);
	});

	test("mounted writable over a path of the stack: the inner mount that becomes writable is new", () => {
		const up = (inner: Obj) =>
			model({
				a: svc({ volumes: [bind("/srv/up")] }),
				b: svc({ volumes: [bind("/srv/up/deeper", inner)] }),
			});
		expect(added(up({ read_only: true }), up({}))).toEqual([
			expect.stringContaining("nested:/srv/up>/srv/up/deeper"),
		]);
	});

	test("a secrets file that another service reads is new", () => {
		const secrets = (users: string[]) =>
			model(
				Object.fromEntries(
					["a", "b"].map((name) => [
						name,
						svc(users.includes(name) ? { secrets: [{ source: "key" }] } : {}),
					]),
				),
				{ secrets: { key: { file: "/opt/key" } } },
			);
		expect(shown(added(secrets(["a"]), secrets(["a", "b"])))).toEqual([
			"/opt/key (used by b, read only)",
		]);
		expect(added(secrets(["a", "b"]), secrets(["a"]))).toEqual([]);
	});

	test("a folder a volume binds: writable, or one more service, is new", () => {
		const volume = (mounts: Record<string, Obj>) =>
			model(
				Object.fromEntries(
					Object.entries(mounts).map(([name, over]) => [
						name,
						svc({
							volumes: [{ type: "volume", source: "v", target: "/v", ...over }],
						}),
					]),
				),
				{
					volumes: {
						v: {
							driver_opts: { type: "none", o: "bind", device: "/opt/tapes" },
						},
					},
				},
			);
		expect(
			stronger(volume({ a: { read_only: true } }), volume({ a: {} })),
		).toEqual(["/opt/tapes (used by a, can write)"]);
		expect(added(volume({ a: {} }), volume({ a: {}, b: {} }))).not.toEqual([]);
		expect(
			added(volume({ a: {}, b: {} }), volume({ b: { read_only: true } })),
		).toEqual([]);
	});

	test("a bind that passes new mounts on to the host is new", () => {
		const shared = model({
			web: svc({
				volumes: [bind("/opt/tapes", { bind: { propagation: "rshared" } })],
			}),
		});
		expect(added(rw, shared)).not.toEqual([]);
	});

	test("in the private folder of a check and in the stack's folder gives the same key", () => {
		const nested = (dir: string) =>
			model({
				web: svc({
					volumes: [bind(dir), bind(`${dir}/site.conf`, { read_only: true })],
				}),
			});
		expect(
			inStackFolder(
				keys(nested("/tmp/v-1"), undefined, "/tmp/v-1"),
				"/tmp/v-1",
			),
		).toEqual(inStackFolder(keys(nested(DIR)), DIR));
	});
});

describe("volumes and networks with a driver or options", () => {
	const volume = (def: Obj, users: Record<string, Obj> = { web: {} }) =>
		model(
			Object.fromEntries(
				Object.entries(users).map(([name, over]) => [
					name,
					svc({
						volumes: [{ type: "volume", source: "v", target: "/v", ...over }],
					}),
				]),
			),
			{ volumes: { v: def } },
		);
	const rclone = (remote: string) => ({
		driver: "rclone",
		driver_opts: { remote },
	});

	test("another option value of a volume driver is new", () => {
		expect(stronger(volume(rclone("one")), volume(rclone("two")))).toEqual([
			"v:driver=rclone (used by web, can write)",
		]);
	});

	test("another option of a volume without a device is new", () => {
		const opts = (o: string) => ({ driver_opts: { type: "none", o } });
		expect(added(volume(opts("bind")), volume(opts("bind,dev")))).not.toEqual(
			[],
		);
	});

	test("one more service on the volume, or writing to it, is new", () => {
		const nfs = {
			driver_opts: { type: "nfs", o: "addr=192.168.1.9", device: ":/tank" },
		};
		const one = volume(nfs, { web: { read_only: true } });
		expect(added(one, volume(nfs, { web: {} }))).not.toEqual([]);
		expect(
			added(one, volume(nfs, { web: { read_only: true }, db: {} })),
		).not.toEqual([]);
		expect(added(volume(nfs, { web: {} }), one)).toEqual([]);
	});

	test("another stack's volume under the same name in the file is new", () => {
		const inventory: ExternalInventory = {
			networks: [],
			volumes: ["other_db", "other_secrets"].map(
				(name) =>
					({
						name,
						driver: "local",
						options: {},
						labels: { "com.docker.compose.project": "other" },
					}) as unknown as VolumeRecord,
			),
		};
		const external = (name: string) => volume({ external: true, name });
		expect(
			added(external("other_db"), external("other_secrets"), {
				before: inventory,
				after: inventory,
			}),
		).not.toEqual([]);
	});

	const network = (
		def: Obj,
		services: Obj = { web: { networks: { n: null } } },
	) =>
		model(
			Object.fromEntries(
				Object.entries(services).map(([name, over]) => [
					name,
					svc(over as Obj),
				]),
			),
			{ networks: { n: def } },
		);
	const macvlan = (parent: string, over: Obj = {}) => ({
		driver: "macvlan",
		driver_opts: { parent },
		...over,
	});
	const on = { networks: { n: null } };

	test("another option value of a network is new", () => {
		expect(
			stronger(network(macvlan("eth0")), network(macvlan("eth1"))),
		).toEqual([
			"n:driver=macvlan (used by web, open network)",
			"n:opts=parent (used by web, open network)",
		]);
	});

	test("one more service on the network is new, also one that shares another's", () => {
		const one = network(macvlan("eth0"), { web: on, db: {} });
		for (const db of [on, { network_mode: "service:web" }]) {
			const two = network(macvlan("eth0"), { web: on, db });
			expect(added(one, two)).not.toEqual([]);
			expect(added(two, one)).toEqual([]);
		}
	});

	test("a closed network that is opened is new; closing it is not", () => {
		const closed = network(macvlan("eth0", { internal: true }));
		const open = network(macvlan("eth0"));
		expect(added(closed, open)).not.toEqual([]);
		expect(added(open, closed)).toEqual([]);
	});

	test("the host's network under an outside name: one more service is new", () => {
		const inventory: ExternalInventory = {
			networks: [
				{
					name: "host",
					driver: "host",
					internal: false,
					subnets: [],
					labels: {},
				} as unknown as NetworkRecord,
			],
			volumes: [],
		};
		const host = { external: true, name: "host" };
		const one = network(host, { web: on, db: {} });
		const two = network(host, { web: on, db: on });
		const out = added(one, two, { before: inventory, after: inventory });
		expect(out.map((k) => k.split("|")[0])).toContain("network_mode_host");
	});

	test("a service that joins the host network or processes of another one is new", () => {
		for (const [key, value, over, code] of [
			[
				"network_mode",
				"host",
				{ network_mode: "service:a" },
				"network_mode_host",
			],
			["pid", "host", { pid: "service:a" }, "pid_host"],
			["ipc", "host", { ipc: "service:a" }, "ipc_host"],
		] as const) {
			const one = model({ a: svc({ [key]: value }), b: svc() });
			const two = model({ a: svc({ [key]: value }), b: svc(over) });
			expect(added(one, two)).toEqual([
				expect.stringMatching(`^${code}\\|b\\|`),
			]);
		}
	});

	test("another option of a log driver is new", () => {
		const log = (tag: string) =>
			model({
				web: svc({
					logging: {
						driver: "syslog",
						options: {
							"syslog-address": "udp://192.168.1.9:514",
							tag,
						},
					},
				}),
			});
		expect(added(log("a"), log("b"))).not.toEqual([]);
	});

	test("another value of an option neod has not reviewed, or of a neod label, is new", () => {
		const option = (value: unknown) => model({ web: svc({ models: value }) });
		expect(added(option({ a: {} }), option({ b: {} }))).not.toEqual([]);
		const label = (value: string) =>
			model({ web: svc({ labels: { "dev.neo.stack": value } }) });
		expect(added(label("one"), label("two"))).not.toEqual([]);
	});

	test("no key holds an option value that may be a password", () => {
		const out = keys(
			model({
				web: svc({
					logging: {
						driver: "splunk",
						options: { "splunk-token": "neo-secret-token-42" },
					},
				}),
			}),
		);
		expect(out.join()).not.toContain("neo-secret-token-42");
	});
});

describe("other ways a setting changes under the same name", () => {
	test("another device permission is new", () => {
		const device = (permissions: string) =>
			model({
				web: svc({
					devices: [{ source: "/dev/dri", target: "/dev/dri", permissions }],
				}),
			});
		expect(added(device("r"), device("rwm"))).not.toEqual([]);
	});

	test("a seccomp profile file with other content is new", () => {
		const base = mkdtempSync(join(tmpdir(), "neo-risk-"));
		try {
			const m = model({
				web: svc({ security_opt: ["seccomp:profile.json"] }),
			});
			const file = join(base, "profile.json");
			writeFileSync(file, '{"defaultAction":"SCMP_ACT_ERRNO"}');
			const before = keys(m, undefined, base);
			expect(newRisks(keys(m, undefined, base), before)).toEqual([]);
			writeFileSync(file, '{"defaultAction":"SCMP_ACT_ALLOW"}');
			expect(newRisks(keys(m, undefined, base), before)).not.toEqual([]);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test("a device path in the stack's folder that is a link pointed elsewhere is new", () => {
		const base = mkdtempSync(join(tmpdir(), "neo-risk-"));
		try {
			mkdirSync(join(base, "p"));
			const link = join(base, "p", "tun");
			const m = model({ web: svc({ devices: [`${link}:/dev/net/tun`] }) });
			symlinkSync("/dev/net/tun", link);
			const before = keys(m, undefined, join(base, "p"));
			rmSync(link);
			symlinkSync("/dev/sda", link);
			expect(newRisks(keys(m, undefined, join(base, "p")), before)).not.toEqual(
				[],
			);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});

describe("the words of a key", () => {
	test("an old key and a plain one are shown as their value", () => {
		expect(riskValueText("bind_outside_roots|web|/opt/tapes")).toBe(
			"/opt/tapes",
		);
		expect(riskValueText("cap_add|web|NET_ADMIN")).toBe("NET_ADMIN");
	});
});

describe("a folder that a volume option holds beside a web address", () => {
	const overlay = (o: string, driver?: string) =>
		model(
			{
				web: svc({ volumes: [{ type: "volume", source: "v", target: "/v" }] }),
			},
			{
				volumes: {
					v: {
						...(driver ? { driver } : {}),
						driver_opts: { type: "overlay", o, device: "overlay" },
					},
				},
			},
		);
	const refused = (m: ComposeModel) => refusedPaths(m, DIR).map((i) => i.code);

	test.each([
		"lowerdir=/srv/stacks/demo/tcp:///etc/neo:/root",
		"upperdir=/srv/stacks/demo/tcp:///var/lib/neo",
		"lowerdir=/srv/stacks/demo/a:tcp:///etc/neo",
		"x=tcp:///etc/neo",
		"x=tcp://h/../etc/neo",
	])("the local driver: %s is refused", (o) => {
		expect(refused(overlay(o))).toContain("refused-path");
		expect(refused(overlay(o, "local"))).toContain("refused-path");
	});

	test("a plugin's address is no folder, a path that only looks like one is", () => {
		const plugin = (url: string) =>
			model(
				{ web: svc() },
				{ volumes: { v: { driver: "rclone", driver_opts: { url } } } },
			);
		expect(refused(plugin("https://example.com/etc/neo"))).toEqual([]);
		expect(refused(plugin("tcp:///etc/neo"))).toContain("refused-path");
		expect(refused(plugin("/srv/x/tcp://h/../../etc/neo"))).toContain(
			"refused-path",
		);
	});
});

describe("a seccomp profile that cannot be read", () => {
	const m = model({ web: svc({ security_opt: ["seccomp:profile.json"] }) });
	const issues = (base: string) =>
		analyzeCompose(m, { projectDir: base, nasMounts: [], warnings: [] })
			.issues.filter((i) => i.severity === "error")
			.map((i) => i.message);

	test("is an error of the check: missing, too large, a folder", () => {
		const base = mkdtempSync(join(tmpdir(), "neo-risk-"));
		const file = join(base, "profile.json");
		try {
			expect(issues(base)).toEqual([
				expect.stringContaining("The seccomp profile profile.json"),
			]);
			writeFileSync(file, "x".repeat(1024 * 1024 + 1));
			expect(issues(base)).toEqual([
				expect.stringContaining("cannot be read or is larger than 1 MB"),
			]);
			rmSync(file);
			mkdirSync(file);
			expect(issues(base)).toHaveLength(1);
			rmSync(file, { recursive: true });
			writeFileSync(file, "{}");
			expect(issues(base)).toEqual([]);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});

describe("what a key is made of", () => {
	test("a value holds nothing that reads as the second part of a key", () => {
		const [key] = keys(
			model({ web: svc({ cgroup_parent: "a\u001fwrite;;other" }) }),
		);
		expect(riskValueText(key as string)).not.toContain("used by");
		expect(riskValueText(key as string)).toContain("write;;other");
	});

	test("a device path that walks out of /dev is followed like any other", () => {
		const base = mkdtempSync(join(tmpdir(), "neo-risk-"));
		try {
			mkdirSync(join(base, "p"));
			const link = join(base, "p", "tun");
			const m = model({
				web: svc({ devices: [`/dev/..${link}:/dev/net/tun`] }),
			});
			symlinkSync("/dev/net/tun", link);
			const before = keys(m, undefined, join(base, "p"));
			rmSync(link);
			symlinkSync("/dev/sda", link);
			expect(newRisks(keys(m, undefined, join(base, "p")), before)).not.toEqual(
				[],
			);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test("neod's own words stay when a secret variable holds the same one", () => {
		const seal = {
			mac: () => "0".repeat(16),
			hide: (t: string) => t.split("true").join("[redacted]"),
		};
		const flags = riskFlags(
			model({ web: svc({ privileged: true }) }),
			DIR,
			undefined,
			undefined,
			[],
			[],
			seal,
		);
		expect(flags.map(riskKey)).toEqual(["privileged|web|true"]);
	});

	test("a log address that holds a comma does not read as a second address", () => {
		const [key] = keys(
			model({
				web: svc({
					logging: {
						driver: "gelf",
						options: {
							"gelf-address":
								"udp://198.51.100.7:1,gelf-address=udp://192.168.1.9:2",
						},
					},
				}),
			}),
		);
		expect(key).not.toContain("192.168.1.9");
	});
});
