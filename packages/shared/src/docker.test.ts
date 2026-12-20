import { describe, expect, test } from "vitest";
import {
	ContainerActionInput,
	ContainerId,
	cidrOverlaps,
	cidrRange,
	DockerImageRef,
	ImagePullInput,
	LOG_LIMITS,
	LogStreamInput,
	NetworkCreateInput,
	RegistryInput,
	VolumeCreateInput,
	VolumeName,
} from "./docker.js";

const HEX64 = "a".repeat(64);
const OP = "3f2b8c1e-6d3a-4c58-9a57-0d6b1d1c8e11";

describe("DockerImageRef", () => {
	test.each([
		"ghcr.io/immich-app/immich-server:v1.118.2",
		"localhost:5000/neo-test/web:1",
		`busybox@sha256:${HEX64}`,
		"busybox",
		"jellyfin/jellyfin:10.10.6",
		"registry.example.com:8443/a/b/c:latest",
		`library/nginx:1.27@sha256:${HEX64}`,
		"a__b/c--d",
	])("accepts %j", (value) => {
		expect(DockerImageRef.safeParse(value).success).toBe(true);
	});
	test.each([
		"-x",
		"--rm",
		"UPPER/x",
		"a b",
		"a\nb",
		"a;b",
		"a$(x)",
		"x:",
		"x:-tag",
		"x@sha256:abc",
		"x@md5:abc",
		"/x",
		"a//b",
		"x".repeat(256),
		"",
	])("rejects %j", (value) => {
		expect(DockerImageRef.safeParse(value).success).toBe(false);
	});
});

describe("ids and names", () => {
	test("a ContainerId is 12 to 64 hex digits, never a name", () => {
		expect(ContainerId.safeParse("abcdef012345").success).toBe(true);
		for (const bad of [
			"-rf",
			"a b",
			"$(x)",
			"abcdef01234",
			"g".repeat(12),
			"A".repeat(12),
		])
			expect(ContainerId.safeParse(bad).success).toBe(false);
	});
	test("a VolumeName cannot start with a dash or dot", () => {
		expect(VolumeName.safeParse("data_1").success).toBe(true);
		for (const bad of ["-x", ".x", "a b", "../x", "x".repeat(65)])
			expect(VolumeName.safeParse(bad).success).toBe(false);
	});
	test("container actions take an id and a known action", () => {
		expect(
			ContainerActionInput.safeParse({ id: "abcdef012345", action: "kill" })
				.success,
		).toBe(true);
		expect(
			ContainerActionInput.safeParse({ id: "abcdef012345", action: "exec" })
				.success,
		).toBe(false);
	});
	test("a pull input needs a valid reference and an opId", () => {
		expect(ImagePullInput.safeParse({ ref: "busybox", opId: OP }).success).toBe(
			true,
		);
		expect(ImagePullInput.safeParse({ ref: "-x", opId: OP }).success).toBe(
			false,
		);
	});
});

describe("cidr helpers", () => {
	test("range of a network", () => {
		expect(cidrRange("10.0.0.0/8")).toEqual([167772160, 184549375]);
		expect(cidrRange("10.0.0.1/24")).toBeNull();
		expect(cidrRange("10.0.0.0/33")).toBeNull();
		expect(cidrRange("256.0.0.0/8")).toBeNull();
		expect(cidrRange("010.0.0.0/8")).toBeNull();
	});
	test("overlap", () => {
		expect(cidrOverlaps("172.30.0.0/24", "172.30.0.0/16")).toBe(true);
		expect(cidrOverlaps("172.31.0.0/16", "172.30.0.0/16")).toBe(false);
		expect(cidrOverlaps("172.20.0.0/14", "172.23.5.0/24")).toBe(true);
	});
});

describe("NetworkCreateInput", () => {
	const ok = (subnet?: string) =>
		NetworkCreateInput.safeParse({ name: "net1", subnet, internal: false })
			.success;
	test("accepts no subnet and private ranges", () => {
		expect(ok(undefined)).toBe(true);
		expect(ok("192.168.50.0/24")).toBe(true);
		expect(ok("10.50.0.0/16")).toBe(true);
	});
	test.each([
		"172.30.0.0/24",
		"172.30.0.0/16",
		"172.17.0.0/24",
		"172.21.4.0/24",
		"172.29.1.0/24",
		"8.8.8.0/24",
		"192.168.0.0/15",
		"192.168.1.0/30",
		"10.0.0.0/8",
		"192.168.50.1/24",
		"not-a-cidr",
		"192.168.0.0/16\n",
	])("rejects %j", (value) => {
		expect(ok(value)).toBe(false);
	});
});

describe("VolumeCreateInput", () => {
	test("nfs settings belong to the nfs driver", () => {
		expect(
			VolumeCreateInput.safeParse({ name: "v1", driver: "local" }).success,
		).toBe(true);
		expect(
			VolumeCreateInput.safeParse({
				name: "v1",
				driver: "nfs",
				nfs: { mount: "nas", subdir: "docker/v1" },
			}).success,
		).toBe(true);
		expect(
			VolumeCreateInput.safeParse({ name: "v1", driver: "nfs" }).success,
		).toBe(false);
		expect(
			VolumeCreateInput.safeParse({
				name: "v1",
				driver: "local",
				nfs: { mount: "nas", subdir: "x" },
			}).success,
		).toBe(false);
		expect(
			VolumeCreateInput.safeParse({
				name: "v1",
				driver: "nfs",
				nfs: { mount: "nas", subdir: "../x" },
			}).success,
		).toBe(false);
	});
});

describe("RegistryInput and LogStreamInput", () => {
	test("registry host is a hostname with an optional port", () => {
		const base = { username: "u", password: "p", note: "" };
		expect(RegistryInput.safeParse({ ...base, host: "ghcr.io" }).success).toBe(
			true,
		);
		expect(
			RegistryInput.safeParse({ ...base, host: "reg.local:5000" }).success,
		).toBe(true);
		for (const bad of ["https://ghcr.io", "a b", "-x", "ghcr.io/x", ""])
			expect(RegistryInput.safeParse({ ...base, host: bad }).success).toBe(
				false,
			);
	});
	test("log tail is bounded", () => {
		expect(LogStreamInput.safeParse({ tail: 5000 }).success).toBe(true);
		expect(LogStreamInput.safeParse({ tail: 5001 }).success).toBe(false);
		expect(LogStreamInput.safeParse({ tail: 0 }).success).toBe(false);
		expect(
			LogStreamInput.safeParse({ tail: 10, containers: ["-rf"] }).success,
		).toBe(false);
	});
	test("the log limits are fixed", () => {
		expect(LOG_LIMITS).toEqual({
			MAX_LINE_CHARS: 8192,
			MAX_LINES_PER_SEC: 2000,
			BATCH_MS: 100,
		});
	});
});
