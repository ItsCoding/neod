import type {
	ContainerRecord,
	ContainerSecurity,
	VolumeRecord,
} from "@neo/host";
import { describe, expect, test } from "vitest";
import {
	devProofOf,
	REACHES_HOST,
	reachesHostOf,
	containerRiskReason as riskReason,
	terminalAppOf,
} from "./container-risk.js";
import { appOfProcedure } from "./map.js";

const volume = (
	name: string,
	options: Record<string, string> = {},
	driver = "local",
): VolumeRecord => ({
	name,
	driver,
	labels: {},
	mountpoint: `/var/lib/docker/volumes/${name}/_data`,
	options,
	createdAt: null,
});

const containerRiskReason = (
	c: ContainerRecord,
	volumes: readonly VolumeRecord[] | null = [volume("v")],
) => riskReason(c, volumes);

const plain: ContainerSecurity = {
	privileged: false,
	capAdd: [],
	networkMode: "bridge",
	pidMode: "",
	ipcMode: "private",
	utsMode: "",
	usernsMode: "",
	devices: [],
	securityOpt: [],
	user: "",
};

const record = (
	security: Partial<ContainerSecurity> | undefined,
	mounts: ContainerRecord["mounts"] = [],
	extra: Partial<ContainerRecord> = {},
): ContainerRecord =>
	({
		id: "a".repeat(64),
		name: "web",
		mounts,
		...extra,
		...(security ? { security: { ...plain, ...security } } : {}),
	}) as ContainerRecord;

const bind = (source: string, target = "/x") => ({
	type: "bind" as const,
	source,
	target,
	rw: true,
	volume: null,
});

describe("containerRiskReason: when a shell in a container is a shell on the host", () => {
	test("an ordinary container is not risky, with or without folders and volumes", () => {
		expect(containerRiskReason(record({}))).toBeNull();
		expect(
			containerRiskReason(
				record({}, [
					bind("/srv/stacks/app/data", "/data"),
					bind("/mnt/neo/nas/media", "/media"),
					{
						type: "volume",
						source: "/var/lib/docker/volumes/v/_data",
						target: "/v",
						rw: true,
						volume: "v",
					},
				]),
			),
		).toBeNull();
	});

	test.each<[string, Partial<ContainerSecurity>, RegExp]>([
		["privileged", { privileged: true }, /privileged/],
		["SYS_ADMIN added", { capAdd: ["SYS_ADMIN"] }, /capabilities SYS_ADMIN/],
		["the host's network", { networkMode: "host" }, /network of the host/],
		[
			"another container's network",
			{ networkMode: "container:abc" },
			/another container/,
		],
		["the host's processes", { pidMode: "host" }, /processes/],
		["the host's IPC", { ipcMode: "host" }, /IPC/],
		["the host's UTS", { utsMode: "host" }, /UTS/],
		["the host's user namespace", { usernsMode: "host" }, /user namespace/],
		["a device", { devices: ["/dev/sda"] }, /devices/],
		[
			"seccomp off",
			{ securityOpt: ["seccomp=unconfined"] },
			/security options/,
		],
		[
			"apparmor off",
			{ securityOpt: ["apparmor=unconfined"] },
			/security options/,
		],
		["labels off", { securityOpt: ["label=disable"] }, /security options/],
	])("%s", (_name, security, reason) => {
		expect(containerRiskReason(record(security))).toMatch(reason);
	});

	test.each([
		["/var/run/docker.sock", "/var/run/docker.sock"],
		["/run/docker.sock", "/docker.sock"],
		["/srv/x/docker.sock", "/var/run/docker.sock"],
		["/run/containerd/containerd.sock", "/run/containerd/containerd.sock"],
	])("the Docker socket (%s)", (source, target) => {
		expect(containerRiskReason(record({}, [bind(source, target)]))).toMatch(
			/Docker socket/,
		);
	});

	test.each([
		"/",
		"/etc",
		"/etc/ssh",
		"/proc",
		"/proc/1/root",
		"/sys",
		"/sys/fs/cgroup",
		"/dev",
		"/dev/sda1",
		"/run",
		"/run/containerd",
		"/run/user/1000",
		"/var",
		"/var/run",
		"/var/lib",
		"/var/lib/docker",
		"/var/lib/docker/volumes/x/_data",
		"/var/lib/neo",
		"/usr",
		"/usr/local/bin",
		"/home",
		"/home/user/.ssh",
		"/root",
		"/root/.ssh",
		"/boot",
		"/boot/efi",
		"/srv/../etc",
		"/etc/",
		"/etc/../etc/ssh",
	])(
		"a bind of the host path %s (the folder, below it or above it)",
		(source) => {
			expect(containerRiskReason(record({}, [bind(source)]))).toMatch(
				/host folder/,
			);
		},
	);

	test.each([
		"/srv/stacks/app/data",
		"/srv",
		"/mnt/neo/nas/media",
		"/mnt",
		"/opt/data",
		"/tmp/x",
		"/srv/stacks/etc",
		"/home2/x",
		"/variable",
	])("a bind of %s is an ordinary folder", (source) => {
		expect(containerRiskReason(record({}, [bind(source)]))).toBeNull();
	});

	test.each<[string, string, Record<string, string>, RegExp]>([
		[
			"a bind of /run made as a volume",
			"sock",
			{ type: "none", o: "bind", device: "/run" },
			/host folder \/run/,
		],
		[
			"the socket itself made as a volume",
			"sock",
			{ type: "none", o: "bind", device: "/run/docker.sock" },
			/Docker socket/,
		],
		[
			"a bind of /var/lib made as a volume (o only)",
			"w",
			{ o: "bind", device: "/var/lib" },
			/host folder \/var\/lib/,
		],
		[
			"a device path made as a volume",
			"w",
			{ type: "ext4", device: "/dev/sda1" },
			/host folder \/dev\/sda1/,
		],
		[
			"a bind without a device",
			"w",
			{ type: "none", o: "bind" },
			/cannot be resolved/,
		],
		[
			"options of a kind that is not known",
			"w",
			{ type: "overlay", o: "lowerdir=/x" },
			/cannot be resolved/,
		],
	])("a named volume that is %s", (_name, name, options, reason) => {
		const c = record({}, [
			{
				type: "volume",
				source: `/var/lib/docker/volumes/${name}/_data`,
				target: "/var/run",
				rw: true,
				volume: name,
			},
		]);
		expect(containerRiskReason(c, [volume(name, options)])).toMatch(reason);
	});

	test("a named volume that is plain, an NFS share or a folder that is no host folder is not risky", () => {
		const mounts = ["v", "nfs", "data"].map((name) => ({
			type: "volume" as const,
			source: `/var/lib/docker/volumes/${name}/_data`,
			target: `/${name}`,
			rw: true,
			volume: name,
		}));
		expect(
			containerRiskReason(record({}, mounts), [
				volume("v"),
				volume("nfs", {
					type: "nfs",
					o: "addr=10.0.0.2,rw",
					device: ":/export",
				}),
				volume("data", { type: "none", o: "bind", device: "/srv/stacks/x" }),
			]),
		).toBeNull();
	});

	test("a named volume of another driver, one that is not listed, and a list that failed are risky", () => {
		const c = record({}, [
			{
				type: "volume",
				source: "/x",
				target: "/v",
				rw: true,
				volume: "v",
			},
		]);
		expect(containerRiskReason(c, [volume("v", {}, "rexray")])).toMatch(
			/another driver/,
		);
		expect(containerRiskReason(c, [volume("other")])).toMatch(/not known/);
		expect(containerRiskReason(c, null)).toMatch(/not known/);
	});

	test.each([
		["a device cgroup rule", "cgroup rule b *:* rwm"],
		["a device request", "request nvidia"],
	])("%s counts as a device", (_name, device) => {
		expect(containerRiskReason(record({ devices: [device] }))).toMatch(
			/host devices/,
		);
	});

	test("a mount of an unknown type or without a source is risky (fails closed)", () => {
		expect(
			containerRiskReason(record({}, [], { unresolvedMounts: ["cluster"] })),
		).toMatch(/cannot be judged \(cluster\)/);
		expect(
			containerRiskReason(
				record({}, [
					{ type: "other", source: "/x", target: "/y", rw: true, volume: null },
				] as unknown as ContainerRecord["mounts"]),
			),
		).toMatch(/unknown type/);
		expect(containerRiskReason(record({}, [bind("", "/x")]))).toMatch(
			/cannot be judged/,
		);
	});

	test("a record that does not list its mounts is risky", () => {
		expect(containerRiskReason({ ...record({}), mounts: undefined })).toMatch(
			/mounts are not known/,
		);
	});

	test("a record that does not say what it may do is risky", () => {
		expect(containerRiskReason(record(undefined))).toMatch(/not known/);
	});
});

describe("terminalAppOf: the app a terminal session is judged as", () => {
	const docker = (c: ContainerRecord | null | "throws") => ({
		container: async () => {
			if (c === "throws") throw new Error("docker is down");
			return c;
		},
	});
	const id = "b".repeat(64);
	const dev = async () => true;
	const notDev = async () => false;

	test("the host, and no target at all, are the host's terminal", async () => {
		expect(await terminalAppOf(docker(null), "host")).toBe("hostTerminal");
		expect(await terminalAppOf(docker(null), undefined)).toBe("hostTerminal");
		expect(await terminalAppOf(docker(null), "")).toBe("hostTerminal");
	});

	test("a machine is a shells target and Docker is not asked", async () => {
		expect(await terminalAppOf(docker("throws"), "windows-vm")).toBe("shells");
	});

	test("every container is the host's terminal, however plain it looks, unless it is a proven dev container", async () => {
		const plainContainer = record({}, [bind("/mnt/neo/media")]);
		expect(await terminalAppOf(docker(plainContainer), id)).toBe(
			"hostTerminal",
		);
		expect(await terminalAppOf(docker(plainContainer), id, notDev)).toBe(
			"hostTerminal",
		);
		expect(
			await terminalAppOf(docker(record({ privileged: true })), id, notDev),
		).toBe("hostTerminal");
		expect(await terminalAppOf(docker(plainContainer), id, dev)).toBe("shells");
	});

	test("the proof is asked about the container's own id, not the target as written", async () => {
		const asked: string[] = [];
		await terminalAppOf(docker(record({})), "b".repeat(12), async (cid) => {
			asked.push(cid);
			return true;
		});
		expect(asked).toEqual(["a".repeat(64)]);
	});

	test("a proof that fails is not a dev container", async () => {
		expect(
			await terminalAppOf(docker(record({})), id, async () => {
				throw new Error("docker is down");
			}),
		).toBe("hostTerminal");
	});

	test("an id that is no container (a machine named like one, or a container that is gone) is a shells target", async () => {
		expect(await terminalAppOf(docker(null), id, dev)).toBe("shells");
	});

	test("a Docker that does not answer is judged as the host", async () => {
		expect(await terminalAppOf(docker("throws"), id, dev)).toBe("hostTerminal");
	});
});

describe("terminalAppOf and appOfProcedure judge every target the same (the websocket and paste routes use the first, tRPC the second)", () => {
	const WEB = "c".repeat(64);
	const container = (isDev: boolean) => ({
		docker: {
			container: async () =>
				({ ...record({}), id: WEB }) as unknown as ContainerRecord,
		},
		isDev: async () => isDev,
	});
	// what tRPC does for a terminal call (`trpc.ts`): the map's answer, and for `shells` the proof-aware `terminalAppOf` again
	const viaProcedure = async (
		target: string | undefined,
		c: ReturnType<typeof container>,
	) => {
		const app = appOfProcedure("terminal.sessions.create", { target });
		if (app !== "shells") return app;
		return terminalAppOf(c.docker, target, c.isDev);
	};
	const rows: Array<[string, string | undefined, "hostTerminal" | "shells"]> = [
		["no target", undefined, "hostTerminal"],
		["the host", "host", "hostTerminal"],
		["a machine", "windows-vm", "shells"],
		["a box id", "box-0a1b2c3d", "hostTerminal"],
		["a box id of another box", "box-ffffffff", "hostTerminal"],
		["too short for a box id", "box-1", "shells"],
		["too long for a box id", "box-0a1b2c3d0", "shells"],
		["upper case, so no box id", "box-0A1B2C3D", "shells"],
		["a box id with a prefix", "xbox-0a1b2c3d", "shells"],
		["a box id with a suffix", "box-0a1b2c3d-vm", "shells"],
		["a plain name with box in it", "dev-box", "shells"],
		["a container id", WEB, "hostTerminal"],
	];
	test.each(rows)("%s (%s) is %s on both", async (_name, target, expected) => {
		const c = container(false);
		expect(await terminalAppOf(c.docker, target, c.isDev)).toBe(expected);
		expect(await viaProcedure(target, c)).toBe(expected);
	});

	test("a proven dev container is the shells app on both", async () => {
		const c = container(true);
		expect(await terminalAppOf(c.docker, WEB, c.isDev)).toBe("shells");
		expect(await viaProcedure(WEB, c)).toBe("shells");
	});

	test("a box id is the host terminal's without asking Docker or the dev proof", async () => {
		const asked: string[] = [];
		const app = await terminalAppOf(
			{
				container: async () => {
					asked.push("docker");
					return null;
				},
			},
			"box-0a1b2c3d",
			async () => {
				asked.push("proof");
				return true;
			},
		);
		expect(app).toBe("hostTerminal");
		expect(asked).toEqual([]);
	});
});

describe("reachesHostOf: the warning label, information only", () => {
	const none = { volumes: async () => [] as VolumeRecord[] };

	test("a container that can reach the host gets the label with the reason", async () => {
		expect(await reachesHostOf(none, record({ privileged: true }))).toBe(
			`${REACHES_HOST} (it runs privileged)`,
		);
		expect(
			await reachesHostOf(none, record({}, [bind("/var/run/docker.sock")])),
		).toMatch(/^This container can reach the host \(/);
	});

	test("an ordinary container has no label", async () => {
		expect(
			await reachesHostOf(none, record({}, [bind("/mnt/neo/media")])),
		).toBe(null);
	});

	test("a volume list that fails counts as unknown", async () => {
		const c = record({}, [
			{
				type: "volume" as const,
				source: "/var/lib/docker/volumes/v/_data",
				target: "/x",
				rw: true,
				volume: "v",
			},
		]);
		expect(
			await reachesHostOf(
				{
					volumes: async () => {
						throw new Error("down");
					},
				},
				c,
			),
		).toMatch(/^This container can reach the host/);
	});
});

describe("devProofOf", () => {
	test("no app service means no proof; a proof answers true for a dev container only", async () => {
		expect(devProofOf(undefined)).toBeUndefined();
		const proof = devProofOf({
			isDevContainer: async (ref: string) =>
				ref === "dev" ? { app: "a" } : null,
		});
		expect(await proof?.("dev")).toBe(true);
		expect(await proof?.("other")).toBe(false);
	});
});

describe("terminalAppOf with other boxes", () => {
	const none = { container: async () => null };
	const id = "c".repeat(64);

	test("a container this server does not have is the host's terminal: it may be on another box", async () => {
		expect(await terminalAppOf(none, id, undefined, () => true)).toBe(
			"hostTerminal",
		);
		expect(await terminalAppOf(none, id, undefined, () => false)).toBe(
			"shells",
		);
		expect(await terminalAppOf(none, "windows-vm", undefined, () => true)).toBe(
			"shells",
		);
	});
});
