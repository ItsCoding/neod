import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { dockerError } from "./errors.js";
import { parseDockerEvent } from "./events.js";
import {
	parseImages,
	parseInspectContainers,
	parseJsonLines,
	parseNetworks,
	parsePrune,
	parsePullDigest,
	parseSize,
	parseStats,
	parseSystemDf,
	parseVolumeSizes,
	parseVolumes,
} from "./parse.js";

// The fixtures were captured on the dev target (Docker 29.9.3, Compose 5.7.0, arm64) with the environment of D2.
const fixture = (name: string): string =>
	readFileSync(
		new URL(`../../test/fixtures/docker/${name}`, import.meta.url),
		"utf8",
	);

describe("containers", () => {
	test("docker inspect of a compose container becomes a record", () => {
		const [c] = parseInspectContainers(fixture("inspect-container.json"));
		expect(c).toMatchObject({
			id: "a531ce4ad551aef6dc112d44990c6a9b5ad53e0a08c7306f1318f28ca8b58171",
			name: "neo-t-fixture-web-1",
			stack: null,
			project: "neo-t-fixture",
			service: "web",
			image: "busybox:1.37",
			state: "running",
			health: "unhealthy",
			exitCode: null,
			startedAt: Date.parse("2026-11-04T19:48:36.602Z"),
			restartCount: 0,
			ports: ["127.0.0.1:18080->8080/tcp"],
			networks: [{ name: "neo-t-fixture_default", ip: "172.20.1.2" }],
		});
		expect(c?.labels["com.docker.compose.project"]).toBe("neo-t-fixture");
		expect(c?.labels["neo.test"]).toBe("1");
	});

	test("unknown keys are ignored and missing keys take a default", () => {
		const [c] = parseInspectContainers(
			JSON.stringify([
				{ Id: "x".repeat(64), Name: "/odd", FutureThing: { a: 1 }, State: {} },
			]),
		);
		expect(c).toMatchObject({
			name: "odd",
			project: null,
			service: null,
			image: "",
			state: "dead",
			health: null,
			startedAt: null,
			restartCount: 0,
			ports: [],
			networks: [],
		});
	});

	test("only a container started with --rm says that Docker removes it when it stops", () => {
		const removed = (HostConfig: object) =>
			parseInspectContainers(JSON.stringify([{ Id: "x", HostConfig }]))[0]
				?.autoRemove;
		expect(removed({ AutoRemove: true })).toBe(true);
		expect(removed({ AutoRemove: false })).toBeUndefined();
		expect(removed({})).toBeUndefined();
	});

	test("an exited container has its exit code; an unpublished port is listed without an address", () => {
		const [c] = parseInspectContainers(
			JSON.stringify([
				{
					Id: "a".repeat(64),
					Name: "/job",
					Config: { Image: "x:1", Labels: {} },
					State: {
						Status: "exited",
						Running: false,
						ExitCode: 3,
						StartedAt: "0001-01-01T00:00:00Z",
					},
					NetworkSettings: { Ports: { "8080/tcp": null }, Networks: {} },
				},
			]),
		);
		expect(c).toMatchObject({
			state: "exited",
			exitCode: 3,
			startedAt: null,
			ports: ["8080/tcp"],
		});
	});

	test("the mounts of a container: a bind, a named volume (its folder under the Docker root) and a tmpfs", () => {
		const [c] = parseInspectContainers(
			JSON.stringify([
				{
					Id: "a".repeat(64),
					Name: "/jd",
					Mounts: [
						{
							Type: "bind",
							Source: "/srv/stacks/gluetun/downloads",
							Destination: "/output",
							Mode: "",
							RW: true,
						},
						{
							Type: "volume",
							Name: "jd_cache",
							Source: "/var/lib/docker/volumes/jd_cache/_data",
							Destination: "/cache",
							Driver: "local",
							RW: false,
						},
						{ Type: "tmpfs", Destination: "/run", RW: true },
						{ Type: "bind", Source: "", Destination: "/x", RW: true },
						"junk",
					],
				},
			]),
		);
		expect(c?.mounts).toEqual([
			{
				type: "bind",
				source: "/srv/stacks/gluetun/downloads",
				target: "/output",
				rw: true,
				volume: null,
			},
			{
				type: "volume",
				source: "/var/lib/docker/volumes/jd_cache/_data",
				target: "/cache",
				rw: false,
				volume: "jd_cache",
			},
		]);
		// the bind without a source and the entry that is no object cannot be judged: they are listed, not dropped
		expect(c?.unresolvedMounts).toEqual(["bind", "?"]);
	});

	test("a mount of an unknown type is listed as unresolved", () => {
		const [c] = parseInspectContainers(
			JSON.stringify([
				{
					Id: "c".repeat(64),
					Name: "/x",
					Mounts: [{ Type: "cluster", Source: "/a", Destination: "/b" }],
				},
			]),
		);
		expect(c?.mounts).toEqual([]);
		expect(c?.unresolvedMounts).toEqual(["cluster"]);
	});

	test("a container without mounts has an empty list", () => {
		const [c] = parseInspectContainers(
			JSON.stringify([{ Id: "b".repeat(64), Name: "/x" }]),
		);
		expect(c?.mounts).toEqual([]);
	});

	test("an empty list is no containers", () => {
		expect(parseInspectContainers("[]")).toEqual([]);
		expect(parseInspectContainers("")).toEqual([]);
	});
});

describe("images, volumes, networks", () => {
	test("images", () => {
		const images = parseImages(fixture("images.json"));
		const busybox = images.find((i) => i.repoTags.includes("busybox:1.37"));
		expect(busybox).toMatchObject({
			id: "sha256:d82c2ab94640ded77cf76514ce6a84870761105058a4a9e51b05a8a79be97a6c",
			sizeBytes: 6141220,
			createdAt: Date.parse("2024-09-26T21:31:42Z"),
		});
		expect(busybox?.repoDigests[0]).toContain("busybox@sha256:");
	});

	test("a dangling image has no tags", () => {
		const [i] = parseImages(
			JSON.stringify([{ Id: "sha256:ab", RepoTags: null, Size: 5 }]),
		);
		expect(i).toMatchObject({ repoTags: [], repoDigests: [], sizeBytes: 5 });
	});

	test("volumes", () => {
		const [v] = parseVolumes(fixture("volumes.json"));
		expect(v).toMatchObject({
			name: "neo-t-fixture_data",
			driver: "local",
			mountpoint: "/var/lib/docker/volumes/neo-t-fixture_data/_data",
			options: {},
			createdAt: Date.parse("2026-11-04T19:48:36Z"),
		});
		expect(v?.labels["neo.test"]).toBe("1");
	});

	test("networks: neo-proxy is internal with its subnet, a compose network lists its container", () => {
		const nets = parseNetworks(fixture("inspect-network.json"));
		const proxy = nets.find((n) => n.name === "neo-proxy");
		expect(proxy).toMatchObject({
			driver: "bridge",
			internal: true,
			subnets: [{ subnet: "172.30.0.0/16", gateway: "172.30.0.1" }],
		});
		const stack = nets.find((n) => n.name === "neo-t-fixture_default");
		expect(stack?.internal).toBe(false);
		expect(stack?.containers).toEqual([
			{
				id: "a531ce4ad551aef6dc112d44990c6a9b5ad53e0a08c7306f1318f28ca8b58171",
				ipv4: "172.20.1.2",
			},
		]);
	});
});

describe("sizes, stats, disk usage", () => {
	test("docker's human sizes", () => {
		expect(parseSize("0B")).toBe(0);
		expect(parseSize("12.3MB")).toBe(12_300_000);
		expect(parseSize("1.5GiB")).toBe(1_610_612_736);
		expect(parseSize("8.192kB")).toBe(8192);
		expect(parseSize("1.113MiB")).toBe(1_167_065);
		expect(parseSize("N/A")).toBe(0);
		expect(parseSize("")).toBe(0);
	});

	test("stats", () => {
		const [s] = parseStats(fixture("stats.jsonl"), 42);
		expect(s).toEqual({
			id: "a531ce4ad551aef6dc112d44990c6a9b5ad53e0a08c7306f1318f28ca8b58171",
			cpuPercent: 0.05,
			memoryBytes: 1_167_065,
			memoryLimitBytes: Math.round(7.749 * 1024 ** 3),
			// NetIO "1.25kB / 126B" and BlockIO "307kB / 0B": the counters the Activity app turns into rates
			netRxBytes: 1250,
			netTxBytes: 126,
			blockReadBytes: 307_000,
			blockWriteBytes: 0,
			at: 42,
		});
		expect(parseStats("", 1)).toEqual([]);
		// a missing or odd column is 0, never NaN
		expect(
			parseStats('{"ID":"x","NetIO":"--","BlockIO":""}', 1)[0],
		).toMatchObject({ netRxBytes: 0, netTxBytes: 0, blockReadBytes: 0 });
	});

	test("system df", () => {
		expect(parseSystemDf(fixture("system-df.jsonl"))).toEqual({
			imagesBytes: 152_800_000,
			containersBytes: 8192,
			volumesBytes: 0,
			buildCacheBytes: 0,
		});
	});

	test("volume sizes from system df -v", () => {
		expect(parseVolumeSizes(fixture("system-df-v.json"))).toEqual({
			"neo-t-fixture_data": 0,
		});
	});
});

describe("pull and prune output", () => {
	test("the digest of a pull", () => {
		expect(parsePullDigest(fixture("pull-ok.txt"))).toBe(
			"sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec",
		);
		expect(parsePullDigest("nothing")).toBeNull();
	});

	test("prune lists the deleted ids and the reclaimed space", () => {
		expect(parsePrune(fixture("prune.txt"))).toEqual({
			reclaimedBytes: 0,
			removed: [],
		});
		const id = `sha256:${"a".repeat(64)}`;
		expect(
			parsePrune(
				`Deleted Images:\nuntagged: x:1\ndeleted: ${id}\n\nTotal reclaimed space: 12.5MB\n`,
			),
		).toEqual({ reclaimedBytes: 12_500_000, removed: [id] });
	});
});

describe("events", () => {
	test("every line of a captured stream is an event or skipped", () => {
		const lines = parseJsonLines(fixture("events.jsonl"));
		expect(lines).toHaveLength(12);
		const events = lines.map(parseDockerEvent);
		expect(events.every((e) => e !== null)).toBe(true);
		expect(
			events.map((e) => e && "action" in e && e.action).slice(0, 6),
		).toEqual(["create", "create", "create", "mount", "connect", "start"]);
		expect(
			events.find((e) => e && "action" in e && e.action === "start"),
		).toMatchObject({
			type: "container",
			name: "neo-t-fixture-web-1",
			project: "neo-t-fixture",
		});
		// the command line of an exec is not in the hint
		expect(JSON.stringify(events)).not.toContain("wget");
	});
});

describe("captured error texts map as the card says", () => {
	const errors = fixture("docker-errors.txt");
	test("each line of the file", () => {
		const lines = errors.split("\n").filter((l) => l.startsWith("Error"));
		expect(lines.map((l) => dockerError(l).code)).toEqual([
			"NOT_FOUND", // No such container
			"CONFLICT", // image is being used
			"CONFLICT", // volume is in use
			"CONFLICT", // has active endpoints
			"CONFLICT", // pool overlaps
		]);
	});
	test("pull access denied names the image", () => {
		expect(dockerError(fixture("pull-error.txt")).message).toBe(
			"image neo-t-nobody/nothing-here not found or private",
		);
	});
	test("a compose file that does not parse is INVALID", () => {
		const e = dockerError(fixture("compose-config-error.txt"), {
			compose: true,
		});
		expect(e.code).toBe("INVALID");
		expect(e.message).toContain("did not find expected");
	});
});

describe("compose config", () => {
	test("the captured model has the service, its labels and published port", () => {
		const model = JSON.parse(fixture("compose-config.json"));
		expect(Object.keys(model.services)).toEqual(["web"]);
		expect(model.services.web.environment.GREETING).toBe("hello world");
		expect(model.volumes.data.name).toBe("neo-t-fixture_data");
	});
});

describe("the privileges of a container (HostConfig of docker inspect)", () => {
	const inspect = (hostConfig: unknown, config: unknown = {}) =>
		parseInspectContainers(
			JSON.stringify([
				{ Id: "a".repeat(64), HostConfig: hostConfig, Config: config },
			]),
		)[0]?.security;

	test("a plain container has none", () => {
		expect(
			inspect({ NetworkMode: "bridge", IpcMode: "private", Privileged: false }),
		).toEqual({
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
		});
	});

	test("what widens it is read: privileged, capabilities, host namespaces, devices, security options, the user", () => {
		expect(
			inspect(
				{
					Privileged: true,
					CapAdd: ["SYS_ADMIN"],
					NetworkMode: "host",
					PidMode: "host",
					IpcMode: "host",
					UTSMode: "host",
					UsernsMode: "host",
					Devices: [{ PathOnHost: "/dev/sda", PathInContainer: "/dev/sda" }],
					SecurityOpt: ["seccomp=unconfined"],
				},
				{ User: "1000:1000" },
			),
		).toEqual({
			privileged: true,
			capAdd: ["SYS_ADMIN"],
			networkMode: "host",
			pidMode: "host",
			ipcMode: "host",
			utsMode: "host",
			usernsMode: "host",
			devices: ["/dev/sda"],
			securityOpt: ["seccomp=unconfined"],
			user: "1000:1000",
		});
	});

	test("device cgroup rules and device requests count as devices", () => {
		expect(
			inspect({
				DeviceCgroupRules: ["b *:* rwm"],
				DeviceRequests: [{ Driver: "nvidia", Count: -1 }],
			}),
		).toMatchObject({ devices: ["cgroup rule b *:* rwm", "request nvidia"] });
	});

	test("null lists, as Docker prints them, are empty", () => {
		expect(
			inspect({ CapAdd: null, Devices: null, SecurityOpt: null }),
		).toMatchObject({
			capAdd: [],
			devices: [],
			securityOpt: [],
		});
	});
});
