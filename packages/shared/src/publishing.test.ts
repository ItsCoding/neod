import { describe, expect, test } from "vitest";
import {
	CloudflareStatus,
	PanelPublishInput,
	SetTokenInput,
} from "./cloudflare.js";
import {
	DockerBackupSettingsPatch,
	DockerRestoreInput,
	StackBackupConfig,
} from "./docker-backups.js";
import {
	DnsLabel,
	Exposure,
	HostnameSpec,
	HostnameUpdateInput,
	InternalAddInput,
	InternalLabel,
	InternalRemoveInput,
	InternalUpdateInput,
	MachineHostnameAddInput,
	MachineTarget,
	PublicHostname,
	SetDirectInput,
	StackRouteAccess,
} from "./publishing.js";

describe("labels", () => {
	test("DnsLabel", () => {
		for (const bad of ["", "-a", "a-", "A", "a.b", "a_b", "x".repeat(64)])
			expect(DnsLabel.safeParse(bad).success).toBe(false);
		expect(DnsLabel.safeParse("jelly-1").success).toBe(true);
	});
	test("InternalLabel refuses neod and xn--", () => {
		expect(InternalLabel.safeParse("neo").success).toBe(false);
		expect(InternalLabel.safeParse("xn--bcher-kva").success).toBe(false);
		expect(InternalLabel.safeParse("jellyfin").success).toBe(true);
	});
});

describe("StackRouteAccess", () => {
	test("kinds", () => {
		expect(StackRouteAccess.safeParse({ kind: "any" }).success).toBe(true);
		expect(
			StackRouteAccess.safeParse({ kind: "cidrs", cidrs: [] }).success,
		).toBe(false);
		expect(StackRouteAccess.safeParse({ kind: "nope" }).success).toBe(false);
	});
});

describe("HostnameSpec", () => {
	const spec = {
		label: "jelly",
		zone: "example.net",
		service: "web",
		port: 8096,
		access: { mode: "access", emails: ["a@example.com"] },
	};
	test("accepts a normal spec", () => {
		expect(HostnameSpec.safeParse(spec).success).toBe(true);
	});
	test("an access policy needs at least one email, and valid ones", () => {
		expect(
			HostnameSpec.safeParse({
				...spec,
				access: { mode: "access", emails: [] },
			}).success,
		).toBe(false);
		expect(
			HostnameSpec.safeParse({
				...spec,
				access: { mode: "access", emails: ["x"] },
			}).success,
		).toBe(false);
		expect(
			HostnameSpec.safeParse({ ...spec, access: { mode: "public" } }).success,
		).toBe(true);
	});
	test("hostile zone and port", () => {
		for (const zone of ["a b", "-x.com", "x.com\n", "x/../y"])
			expect(HostnameSpec.safeParse({ ...spec, zone }).success).toBe(false);
		expect(HostnameSpec.safeParse({ ...spec, port: 0 }).success).toBe(false);
		expect(HostnameSpec.safeParse({ ...spec, port: 70000 }).success).toBe(
			false,
		);
	});
});

describe("MachineTarget", () => {
	test("port, scheme and certificate check; skipping the check only applies to https", () => {
		const ok = { port: 8123, scheme: "http", tlsInsecure: false };
		expect(MachineTarget.safeParse(ok).success).toBe(true);
		expect(
			MachineTarget.safeParse({
				port: 8443,
				scheme: "https",
				tlsInsecure: true,
			}).success,
		).toBe(true);
		expect(MachineTarget.safeParse({ ...ok, tlsInsecure: true }).success).toBe(
			false,
		);
		for (const bad of [
			{ ...ok, port: 0 },
			{ ...ok, port: 70000 },
			{ ...ok, scheme: "ftp" },
			{ port: 80, scheme: "http" },
		])
			expect(MachineTarget.safeParse(bad).success).toBe(false);
	});
	test("HostnameUpdateInput may carry a machine target and the acknowledgement", () => {
		const target = { port: 8123, scheme: "http", tlsInsecure: false };
		expect(HostnameUpdateInput.safeParse({ id: "x", target }).success).toBe(
			true,
		);
		expect(
			HostnameUpdateInput.safeParse({
				id: "x",
				target,
				acknowledgeInfrastructure: true,
			}).success,
		).toBe(true);
		expect(
			HostnameUpdateInput.safeParse({ id: "x", target: { port: 0 } }).success,
		).toBe(false);
	});
});

describe("MachineHostnameAddInput", () => {
	const input = {
		machine: "homeassistant",
		label: "ha",
		zone: "example.net",
		access: { mode: "access", emails: ["a@example.com"] },
		target: { port: 8123, scheme: "http", tlsInsecure: false },
	};
	test("a name needs its own target; the acknowledgement is optional", () => {
		const { target: _target, ...without } = input;
		expect(MachineHostnameAddInput.safeParse(without).success).toBe(false);
		expect(
			MachineHostnameAddInput.safeParse({
				...input,
				acknowledgeInfrastructure: true,
			}).success,
		).toBe(true);
		expect(
			MachineHostnameAddInput.safeParse({
				...input,
				target: { port: 8123, scheme: "http", tlsInsecure: true },
			}).success,
		).toBe(false);
	});
	test("accepts label+zone+access and rejects an empty machine", () => {
		expect(MachineHostnameAddInput.safeParse(input).success).toBe(true);
		expect(
			MachineHostnameAddInput.safeParse({ ...input, machine: "" }).success,
		).toBe(false);
		const { machine: _machine, ...without } = input;
		expect(MachineHostnameAddInput.safeParse(without).success).toBe(false);
	});
	test("rejects a label with a dot", () => {
		for (const label of ["a.b", "", "-a", "A"])
			expect(
				MachineHostnameAddInput.safeParse({ ...input, label }).success,
			).toBe(false);
	});
	test("public access needs the same confirm shape as HostnameSpec", () => {
		expect(
			MachineHostnameAddInput.safeParse({
				...input,
				access: { mode: "public" },
			}).success,
		).toBe(true);
		for (const access of [
			{ mode: "access", emails: [] },
			{ mode: "access", emails: ["x"] },
			{ mode: "nope" },
		])
			expect(
				MachineHostnameAddInput.safeParse({ ...input, access }).success,
			).toBe(false);
		for (const zone of ["a b", "-x.com", "x.com\n", "x/../y"])
			expect(
				MachineHostnameAddInput.safeParse({ ...input, zone }).success,
			).toBe(false);
	});
	test("PublicHostname carries a nullable stack and machine", () => {
		const row = {
			label: "ha",
			zone: "example.net",
			service: "",
			port: 1,
			access: { mode: "public" },
			id: "x",
			hostname: "ha.example.net",
			stack: null,
			machine: "homeassistant",
			target: {
				host: "192.168.122.41",
				port: 1,
				scheme: "http",
				tlsInsecure: false,
			},
			enabled: true,
			dns: "ok",
			lastCheck: null,
		};
		expect(PublicHostname.safeParse(row).success).toBe(true);
		const { target: _target, ...noTarget } = row;
		expect(PublicHostname.safeParse(noTarget).success).toBe(false);
		expect(PublicHostname.safeParse({ ...row, target: null }).success).toBe(
			true,
		);
		expect(
			PublicHostname.safeParse({
				...row,
				stack: "blog",
				machine: null,
				target: null,
			}).success,
		).toBe(true);
	});
	test("PublicHostname with orphan set has neither a stack nor a machine; orphan does not excuse a double-owned row", () => {
		const row = {
			label: "ha",
			zone: "example.net",
			service: "",
			port: 1,
			access: { mode: "public" },
			id: "x",
			hostname: "ha.example.net",
			target: null,
			enabled: true,
			dns: "ok",
			lastCheck: null,
		};
		const parse = (over: object) =>
			PublicHostname.safeParse({ ...row, ...over }).success;
		expect(parse({ stack: null, machine: null, orphan: true })).toBe(true);
		expect(parse({ stack: null, machine: null, orphan: false })).toBe(false);
		expect(parse({ stack: "blog", machine: null, orphan: true })).toBe(false);
		expect(parse({ stack: null, machine: "ha", orphan: true })).toBe(false);
		expect(parse({ stack: null, machine: "ha", orphan: false })).toBe(true);
	});
	test("PublicHostname belongs to a stack or a machine: both null and both set are refused", () => {
		const row = {
			label: "ha",
			zone: "example.net",
			service: "",
			port: 1,
			access: { mode: "public" },
			id: "x",
			hostname: "ha.example.net",
			target: null,
			enabled: true,
			dns: "ok",
			lastCheck: null,
		};
		expect(
			PublicHostname.safeParse({ ...row, stack: null, machine: null }).success,
		).toBe(false);
		expect(
			PublicHostname.safeParse({
				...row,
				stack: "blog",
				machine: "homeassistant",
			}).success,
		).toBe(false);
	});
});

describe("internal names of a stack", () => {
	test("InternalAddInput takes a label, service and port; access and auth are optional", () => {
		expect(
			InternalAddInput.safeParse({
				name: "blog",
				label: "blog",
				service: "web",
				port: 80,
			}).success,
		).toBe(true);
		expect(
			InternalAddInput.safeParse({
				name: "blog",
				label: "neo",
				service: "web",
				port: 80,
			}).success,
		).toBe(false);
	});
	test("InternalUpdateInput names the row; every other field is optional", () => {
		expect(
			InternalUpdateInput.safeParse({ name: "blog", id: "abc123" }).success,
		).toBe(true);
		expect(
			InternalUpdateInput.safeParse({ name: "blog", enabled: false }).success,
		).toBe(false);
		expect(
			InternalUpdateInput.safeParse({ name: "blog", id: "a1", port: 0 })
				.success,
		).toBe(false);
	});
	test("the id of an internal name is a route slot (review minor 10)", () => {
		for (const id of ["", "ABC", "a-b", "a".repeat(17), "a b"]) {
			expect(InternalUpdateInput.safeParse({ name: "blog", id }).success).toBe(
				false,
			);
			expect(InternalRemoveInput.safeParse({ name: "blog", id }).success).toBe(
				false,
			);
		}
		expect(
			InternalRemoveInput.safeParse({ name: "blog", id: "0a1b2c3d4e5f" })
				.success,
		).toBe(true);
	});
	test("InternalRemoveInput needs the row id", () => {
		expect(
			InternalRemoveInput.safeParse({ name: "blog", id: "a1" }).success,
		).toBe(true);
		expect(InternalRemoveInput.safeParse({ name: "blog" }).success).toBe(false);
	});
	test("Exposure.internal is a list", () => {
		const base = {
			gateway: true,
			direct: null,
			lanAccess: false,
			hostnames: [],
			pendingDeploy: null,
		};
		expect(Exposure.safeParse({ ...base, internal: [] }).success).toBe(true);
		// the server's pending change is a reason or null, never missing
		expect(
			Exposure.safeParse({ ...base, internal: [], pendingDeploy: "why" })
				.success,
		).toBe(true);
		expect(
			Exposure.safeParse({
				gateway: true,
				direct: null,
				lanAccess: false,
				hostnames: [],
				internal: [],
			}).success,
		).toBe(false);
		expect(Exposure.safeParse({ ...base, internal: null }).success).toBe(false);
		expect(
			Exposure.safeParse({
				...base,
				internal: [
					{
						id: "a1",
						enabled: true,
						label: "blog",
						service: "web",
						port: 80,
						url: "https://blog.lab.example.com",
						ip: null,
						access: { kind: "any" },
						auth: "none",
						routeId: null,
						check: null,
					},
				],
			}).success,
		).toBe(true);
	});
});

describe("direct ports", () => {
	test("host port from 1024", () => {
		const base = {
			name: "jellyfin",
			enabled: true,
			service: "web",
			containerPort: 80,
		};
		expect(SetDirectInput.safeParse({ ...base, hostPort: 8080 }).success).toBe(
			true,
		);
		expect(SetDirectInput.safeParse({ ...base, hostPort: 80 }).success).toBe(
			false,
		);
	});
});

describe("cloudflare", () => {
	test("token length", () => {
		expect(SetTokenInput.safeParse({ token: "x".repeat(19) }).success).toBe(
			false,
		);
		expect(SetTokenInput.safeParse({ token: "x".repeat(40) }).success).toBe(
			true,
		);
		expect(SetTokenInput.safeParse({ token: "x".repeat(201) }).success).toBe(
			false,
		);
	});
	test("panel publishing needs one to twenty emails", () => {
		const base = { enabled: true, label: "dev-host", zone: "example.net" };
		expect(PanelPublishInput.safeParse({ ...base, emails: [] }).success).toBe(
			false,
		);
		expect(
			PanelPublishInput.safeParse({ ...base, emails: ["a@b.co"] }).success,
		).toBe(true);
	});
	test("status shape round trips an empty install", () => {
		const status = {
			configured: false,
			token: null,
			account: null,
			zones: [],
			tunnel: null,
			access: {
				teamDomain: null,
				idps: { defaultIds: [], chosen: false, known: null, checkedAt: null },
				defaultEmails: [],
				sessionDuration: "24h",
			},
			panel: {
				hostname: null,
				idpIds: null,
				label: null,
				emails: [],
				enabled: false,
				gate: { ok: false, reason: "no token" },
			},
			hooksHostname: null,
			health: null,
		};
		expect(CloudflareStatus.parse(status)).toEqual(status);
	});
});

describe("docker backups", () => {
	test("a restore needs a hex snapshot id and a target", () => {
		const base = {
			stack: "jellyfin",
			item: { kind: "volume", name: "data" },
			target: "copy",
			confirm: "jellyfin",
			opId: "3f2b8c1e-6d3a-4c58-9a57-0d6b1d1c8e11",
		};
		expect(
			DockerRestoreInput.safeParse({ ...base, snapshotId: "a1b2c3d4" }).success,
		).toBe(true);
		expect(
			DockerRestoreInput.safeParse({ ...base, snapshotId: "-x" }).success,
		).toBe(false);
		expect(
			DockerRestoreInput.safeParse({
				...base,
				snapshotId: "a1b2c3d4",
				target: "x",
			}).success,
		).toBe(false);
	});
	test("a settings patch needs a key; folders cannot escape", () => {
		expect(DockerBackupSettingsPatch.safeParse({}).success).toBe(false);
		expect(DockerBackupSettingsPatch.safeParse({ enabled: true }).success).toBe(
			true,
		);
		expect(
			DockerBackupSettingsPatch.safeParse({
				target: { mount: "nas", folder: "../x" },
			}).success,
		).toBe(false);
		expect(
			DockerBackupSettingsPatch.safeParse({
				target: { mount: "nas", folder: "neo-backups/docker" },
			}).success,
		).toBe(true);
	});
	test("per-stack config bounds its volume list", () => {
		const volumes = Array.from({ length: 201 }, (_, i) => ({
			name: `v${i}`,
			enabled: true,
			nfs: false,
		}));
		expect(
			StackBackupConfig.safeParse({
				stack: "jellyfin",
				volumes,
				projectDir: true,
				stopDuringBackup: false,
			}).success,
		).toBe(false);
	});
});
