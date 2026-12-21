import type { ComposeModel } from "@neo/host";
import { describe, expect, test } from "vitest";
import { parseDocument } from "yaml";
import { expectGolden } from "./golden.js";
import { buildOverride, type OverrideInput } from "./override.js";

const DIGEST = `sha256:${"a".repeat(64)}`;

const model = (services: ComposeModel["services"]): ComposeModel => ({
	services,
	networks: { default: { name: "demo_default" } },
});

const input = (
	services: ComposeModel["services"],
	extra: Partial<OverrideInput> = {},
): OverrideInput => ({
	model: model(services),
	stackId: "abcdef123456",
	stackName: "demo",
	published: [],
	direct: null,
	lanIp: "192.168.1.50",
	lanAccess: false,
	ipFor: (service) => (service === "db" ? "172.30.1.2" : "172.30.1.1"),
	subnetFor: (network) =>
		network === "back" ? "172.29.1.0/24" : "172.29.0.0/24",
	restartPolicy: "compose",
	limits: {},
	mounts: [],
	pins: {},
	...extra,
});

const WEB = { web: { image: "nginx:1.27" } };

describe("local images", () => {
	const yamlOf = (services: ComposeModel["services"]) =>
		parseDocument(buildOverride(input(services)).yaml).toJS() as {
			services: Record<string, Record<string, unknown>>;
		};

	test("a service on a local/ image is never pulled: pull_policy never", () => {
		const out = yamlOf({
			app: { image: "local/hello:latest" },
			bare: { image: "local/hello" },
			web: { image: "nginx:1.27" },
		});
		expect(out.services.app?.pull_policy).toBe("never");
		expect(out.services.bare?.pull_policy).toBe("never");
		expect(out.services.web).not.toHaveProperty("pull_policy");
	});

	test("Docker Hub's own local namespace written in full is not the local/ namespace", () => {
		const out = yamlOf({ web: { image: "docker.io/local/hello:1" } });
		expect(out.services.web).not.toHaveProperty("pull_policy");
	});
});

describe("buildOverride goldens", () => {
	test("plain: no ports, only the stack label", () => {
		const out = buildOverride(input(WEB));
		expect(out.issues).toEqual([]);
		expectGolden("plain.override.yaml", out.yaml);
	});

	test("published: a fixed address on neo-proxy next to the default network", () => {
		const out = buildOverride(
			input(WEB, {
				published: [{ service: "web" }],
				restartPolicy: "unless-stopped",
			}),
		);
		expect(out.issues).toEqual([]);
		expectGolden("published.override.yaml", out.yaml);
	});

	test("direct: one LAN-address port replaces the project's ports", () => {
		const out = buildOverride(
			input(WEB, {
				direct: { service: "web", containerPort: 80, hostPort: 8081 },
			}),
		);
		expect(out.issues).toEqual([]);
		expectGolden("direct.override.yaml", out.yaml);
	});

	test("lan access: a pool subnet for every network", () => {
		const out = buildOverride(
			input(
				{ web: { image: "nginx:1.27" }, db: { image: "postgres:17" } },
				{
					lanAccess: true,
					model: {
						services: {
							web: { image: "nginx:1.27" },
							db: { image: "postgres:17" },
						},
						networks: { default: {}, back: {}, shared: { external: true } },
					},
				},
			),
		);
		expect(out.issues).toEqual([]);
		expectGolden("lan-access.override.yaml", out.yaml);
	});

	test("rollback pins: images are pinned by digest, build services are skipped", () => {
		const out = buildOverride(
			input(
				{ web: { image: "nginx:1.27" }, app: { build: { context: "." } } },
				{ pins: { web: `nginx@${DIGEST}`, app: `app@${DIGEST}` } },
			),
		);
		expect(out.issues).toEqual([]);
		expectGolden("rollback-pins.override.yaml", out.yaml);
	});

	test("limits: cpus and memory", () => {
		const out = buildOverride(
			input(WEB, { limits: { web: { cpus: 1.5, memoryMiB: 512 } } }),
		);
		expect(out.issues).toEqual([]);
		expectGolden("limits.override.yaml", out.yaml);
	});

	test("nas binds: never create the host folder", () => {
		const out = buildOverride(
			input(
				{
					web: {
						image: "nginx:1.27",
						volumes: [
							{
								type: "bind",
								source: "/mnt/neo/media/film",
								target: "/film",
								bind: { create_host_path: true },
							},
							{ type: "bind", source: "/srv/own", target: "/own" },
						],
					},
				},
				{
					mounts: [
						{
							service: "web",
							kind: "nas",
							source: "/mnt/neo/media/music",
							target: "/music",
							readOnly: true,
						},
						{
							service: "web",
							kind: "volume",
							source: "cache",
							target: "/cache",
							readOnly: false,
						},
					],
				},
			),
		);
		expect(out.issues).toEqual([]);
		expectGolden("nas-binds.override.yaml", out.yaml);
	});

	test("NG: a share root bind stays read-only and never creates the host folder", () => {
		const out = buildOverride(
			input(
				{
					web: {
						image: "nginx:1.27",
						volumes: [
							{
								type: "bind",
								source: "/mnt/neo/movies",
								target: "/media",
								read_only: true,
								bind: { create_host_path: true },
							},
						],
					},
				},
				{
					mounts: [
						{
							service: "web",
							kind: "nas",
							source: "/mnt/neo/movies",
							target: "/more",
							readOnly: true,
						},
					],
				},
			),
		);
		expect(out.issues).toEqual([]);
		const volumes = (
			parseDocument(out.yaml).toJS() as {
				services: { web: { volumes: Record<string, unknown>[] } };
			}
		).services.web.volumes;
		expect(volumes).toEqual([
			{
				type: "bind",
				source: "/mnt/neo/movies",
				target: "/more",
				read_only: true,
				bind: { create_host_path: false },
			},
			{
				type: "bind",
				source: "/mnt/neo/movies",
				target: "/media",
				read_only: true,
				bind: { create_host_path: false },
			},
		]);
	});
});

describe("binds in the login user's home folder never create the host folder", () => {
	const volumesOf = (yaml: string) =>
		(
			parseDocument(yaml).toJS() as {
				services: { web: { volumes: Record<string, unknown>[] } };
			}
		).services.web.volumes;
	const bind = (source: string, target: string) => ({
		type: "bind",
		source,
		target,
		read_only: false,
		bind: { create_host_path: true },
	});

	test("a panel mount below the home folder is written with create_host_path false, one below /srv keeps true", () => {
		const out = buildOverride(
			input(WEB, {
				home: "/home/user",
				mounts: [
					{
						service: "web",
						kind: "bind",
						source: "/home/user/Pictures",
						target: "/pictures",
						readOnly: false,
					},
					{
						service: "web",
						kind: "bind",
						source: "/srv/data/x",
						target: "/x",
						readOnly: false,
					},
				],
			}),
		);
		expect(out.issues).toEqual([]);
		expect(volumesOf(out.yaml)).toEqual([
			{
				type: "bind",
				source: "/home/user/Pictures",
				target: "/pictures",
				read_only: false,
				bind: { create_host_path: false },
			},
			{
				type: "bind",
				source: "/srv/data/x",
				target: "/x",
				read_only: false,
				bind: { create_host_path: true },
			},
		]);
	});

	test("a bind of the compose file below the home folder is re-stated with create_host_path false", () => {
		const out = buildOverride(
			input(
				{
					web: {
						image: "nginx:1.27",
						volumes: [
							bind("/home/user/Pictures", "/pictures"),
							bind("/srv/data/x", "/x"),
							bind("/home/user", "/whole"),
						],
					},
				},
				{ home: "/home/user" },
			),
		);
		// only the one below the home: /srv/data stays as Compose reads it, and the home itself is refused before this
		expect(volumesOf(out.yaml)).toEqual([
			{
				type: "bind",
				source: "/home/user/Pictures",
				target: "/pictures",
				read_only: false,
				bind: { create_host_path: false },
			},
		]);
	});

	test("without a home folder nothing is added", () => {
		const out = buildOverride(
			input({
				web: {
					image: "nginx:1.27",
					volumes: [bind("/home/user/Pictures", "/pictures")],
				},
			}),
		);
		expect(out.yaml).not.toContain("create_host_path");
	});
});

describe("buildOverride safety", () => {
	test("the output is valid yaml with the reset tag on ports", () => {
		const { yaml } = buildOverride(input(WEB));
		const doc = parseDocument(yaml);
		expect(doc.errors).toEqual([]);
		expect(yaml).toContain("ports: !reset []");
	});

	test("a direct port is an override, never merged", () => {
		const { yaml } = buildOverride(
			input(WEB, {
				direct: { service: "web", containerPort: 80, hostPort: 8081 },
			}),
		);
		expect(yaml).toContain("!override");
		expect(yaml).toContain("192.168.1.50:8081:80");
		expect(yaml).not.toContain("0.0.0.0");
		expect(yaml).not.toContain("!reset");
	});

	test("a service name that is not a service name is refused, not written", () => {
		const out = buildOverride(
			input({
				"web\n  evil: {privileged: true}": { image: "x" },
				web: { image: "y" },
			}),
		);
		expect(out.issues).toHaveLength(1);
		expect(out.issues[0]).toMatchObject({ severity: "error", code: "syntax" });
		expect(out.yaml).not.toContain("privileged");
		expect(out.yaml).not.toContain("evil");
	});

	test("a hostile stack name or id writes nothing", () => {
		for (const bad of [
			{ stackName: "demo\nservices: {}" },
			{ stackId: "x: y\n#" },
		]) {
			const out = buildOverride({ ...input(WEB), ...bad });
			expect(out.yaml).toBe("");
			expect(out.issues).toHaveLength(1);
		}
	});

	test("a service named like a yaml scalar stays a string key", () => {
		const out = buildOverride(
			input({ on: { image: "x" }, null: { image: "y" } }),
		);
		const doc = parseDocument(out.yaml).toJS() as {
			services: Record<string, unknown>;
		};
		expect(Object.keys(doc.services).sort()).toEqual(["null", "on"]);
	});

	test("a digest or version that looks numeric is quoted", () => {
		const out = buildOverride(
			input(WEB, { limits: { web: { cpus: 2, memoryMiB: null } } }),
		);
		const doc = parseDocument(out.yaml).toJS() as {
			services: {
				web: { deploy: { resources: { limits: { cpus: unknown } } } };
			};
		};
		expect(doc.services.web.deploy.resources.limits.cpus).toBe("2");
	});

	test("a bad pin is an issue and is not written", () => {
		const out = buildOverride(
			input(WEB, { pins: { web: "nginx@sha256:short\n  privileged: true" } }),
		);
		expect(out.issues[0]).toMatchObject({ code: "syntax", service: "web" });
		expect(out.yaml).not.toContain("privileged");
		expect(out.yaml).not.toContain("image:");
	});

	test("a direct port outside 1024-65535, on a missing service, or taken is refused", () => {
		const low = buildOverride(
			input(WEB, {
				direct: { service: "web", containerPort: 80, hostPort: 80 },
			}),
		);
		expect(low.issues[0]).toMatchObject({ code: "port-conflict" });
		expect(low.yaml).not.toContain(":80");
		const missing = buildOverride(
			input(WEB, {
				direct: { service: "nope", containerPort: 80, hostPort: 8081 },
			}),
		);
		expect(missing.issues).toHaveLength(1);
		const taken = buildOverride(
			input(WEB, {
				direct: { service: "web", containerPort: 80, hostPort: 8081 },
				otherDirectPorts: [8081],
			}),
		);
		expect(taken.issues[0]).toMatchObject({ code: "port-conflict" });
	});

	test("a direct port needs a real IPv4 LAN address (never a wildcard or a hostname)", () => {
		for (const lanIp of ["", "0.0.0.0:1", "host.local", "192.168.1.5\n- x"]) {
			const out = buildOverride(
				input(WEB, {
					lanIp,
					direct: { service: "web", containerPort: 80, hostPort: 8081 },
				}),
			);
			expect(out.issues[0]).toMatchObject({ code: "port-conflict" });
			expect(out.yaml).not.toContain("8081");
		}
	});

	test("network_mode services cannot be published and LAN access flags bridge mode", () => {
		const host = buildOverride(
			input(
				{ web: { image: "x", network_mode: "host" } },
				{ published: [{ service: "web" }] },
			),
		);
		expect(host.issues[0]).toMatchObject({ code: "network-mode" });
		expect(host.yaml).not.toContain("neo-proxy");
		const bridge = buildOverride(
			input(
				{ web: { image: "x", network_mode: "bridge" } },
				{ lanAccess: true },
			),
		);
		expect(bridge.issues[0]).toMatchObject({ code: "network-mode" });
	});

	test("a published service keeps the default network Compose had given it (resolved models list it)", () => {
		const out = buildOverride(
			input(
				{ web: { image: "x", networks: { default: null } } },
				{ published: [{ service: "web" }] },
			),
		);
		const doc = parseDocument(out.yaml).toJS() as {
			services: { web: { networks: Record<string, unknown> } };
		};
		expect(Object.keys(doc.services.web.networks)).toEqual([
			"default",
			"neo-proxy",
		]);
	});

	test("a published service that already has networks does not get default added", () => {
		const out = buildOverride(
			input(
				{ web: { image: "x", networks: { back: null } } },
				{ published: [{ service: "web" }] },
			),
		);
		const doc = parseDocument(out.yaml).toJS() as {
			services: { web: { networks: Record<string, unknown> } };
		};
		expect(Object.keys(doc.services.web.networks)).toEqual(["neo-proxy"]);
	});

	test("list-form networks are read like the map form", () => {
		const list = buildOverride(
			input(
				{ web: { image: "x", networks: ["default", "back"] } },
				{ published: [{ service: "web" }] },
			),
		);
		const doc = parseDocument(list.yaml).toJS() as {
			services: { web: { networks: Record<string, unknown> } };
		};
		expect(Object.keys(doc.services.web.networks)).toEqual([
			"default",
			"neo-proxy",
		]);
		const only = buildOverride(
			input(
				{ web: { image: "x", networks: ["back"] } },
				{ published: [{ service: "web" }] },
			),
		);
		const two = parseDocument(only.yaml).toJS() as {
			services: { web: { networks: Record<string, unknown> } };
		};
		expect(Object.keys(two.services.web.networks)).toEqual(["neo-proxy"]);
	});

	test("added mounts are checked: refused paths, a NAS source outside /mnt/neo, a relative target", () => {
		const out = buildOverride(
			input(WEB, {
				mounts: [
					{
						service: "web",
						kind: "bind",
						source: "/var/lib/neo/secrets.key",
						target: "/s",
						readOnly: false,
					},
					{
						service: "web",
						kind: "bind",
						source: "/srv/../etc/shadow",
						target: "/e",
						readOnly: false,
					},
					{
						service: "web",
						kind: "nas",
						source: "/srv/x",
						target: "/x",
						readOnly: false,
					},
					{
						service: "web",
						kind: "bind",
						source: "/srv/ok",
						target: "rel",
						readOnly: false,
					},
					{
						service: "nope",
						kind: "bind",
						source: "/srv/ok",
						target: "/ok",
						readOnly: false,
					},
					{
						service: "web",
						kind: "volume",
						source: "bad name\n",
						target: "/v",
						readOnly: false,
					},
				],
			}),
		);
		expect(out.issues.map((i) => i.code)).toEqual([
			"refused-path",
			"refused-path",
			"nas-path",
			"syntax",
			"syntax",
			"syntax",
		]);
		expect(out.yaml).not.toContain("volumes");
		expect(out.yaml).not.toContain("secrets.key");
	});

	test("the label carries the stack id so the stack's containers can be found", () => {
		const { yaml } = buildOverride(input(WEB));
		expect(yaml).toContain("dev.neo.stack: abcdef123456");
	});
});

describe("a service that runs once", () => {
	test("is never restarted, whatever the stack's restart policy says", () => {
		const { yaml } = buildOverride(
			input(
				{
					...WEB,
					owner: {
						image: "busybox:1.36",
						labels: { "neo.oneshot": "true" },
					},
				},
				{ restartPolicy: "always" },
			),
		);
		const { services } = parseDocument(yaml).toJS() as {
			services: Record<string, { restart?: string }>;
		};
		expect(services.web?.restart).toBe("always");
		expect(services.owner?.restart).toBeUndefined();
	});
});
