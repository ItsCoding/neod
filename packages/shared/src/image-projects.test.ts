import { describe, expect, test } from "vitest";
import {
	BuildArgs,
	DockerfilePath,
	IMAGE_PROJECTS,
	ImageBuildState,
	ImageProjectCreateInput,
	ImageProjectName,
	ImageProjectNameNotNeos,
	ImageProjectUpdateInput,
	isLocalImageRef,
	isNeoWorkerImageRef,
	localImageRef,
	UseAsLatestInput,
} from "./image-projects.js";

describe("ImageProjectName", () => {
	test.each(["my-app", "a.b_c", "ab", "a1", "a__b", "a--b", "x".repeat(63)])(
		"accepts %j",
		(value) => {
			expect(ImageProjectName.safeParse(value).success).toBe(true);
		},
	);
	test.each([
		"My",
		"-a",
		"a-",
		"a--",
		".images",
		"a",
		"a b",
		"a/b",
		"a..b",
		"a._b",
		"a_-b",
		"x".repeat(64),
		"",
	])("rejects %j", (value) => {
		expect(ImageProjectName.safeParse(value).success).toBe(false);
	});
});

describe("BuildArgs", () => {
	test("accepts plain name and value pairs", () => {
		expect(BuildArgs.safeParse({ VERSION: "1.2", _x1: "" }).success).toBe(true);
	});
	test("refuses a key with a dash or a leading digit", () => {
		expect(BuildArgs.safeParse({ "my-arg": "x" }).success).toBe(false);
		expect(BuildArgs.safeParse({ "1ARG": "x" }).success).toBe(false);
	});
	test("refuses a value with a newline or a NUL, or one over 1000 characters", () => {
		expect(BuildArgs.safeParse({ A: "x\ny" }).success).toBe(false);
		expect(BuildArgs.safeParse({ A: "x\0y" }).success).toBe(false);
		expect(BuildArgs.safeParse({ A: "x".repeat(1001) }).success).toBe(false);
		expect(BuildArgs.safeParse({ A: "x".repeat(1000) }).success).toBe(true);
	});
	test("refuses more than 50 args", () => {
		const many = (n: number) =>
			Object.fromEntries(Array.from({ length: n }, (_, i) => [`K${i}`, "v"]));
		expect(BuildArgs.safeParse(many(50)).success).toBe(true);
		expect(BuildArgs.safeParse(many(51)).success).toBe(false);
	});
});

describe("DockerfilePath", () => {
	test("defaults to Dockerfile and is a normalised relative path", () => {
		expect(DockerfilePath.parse(undefined)).toBe("Dockerfile");
		expect(DockerfilePath.safeParse("docker/Dockerfile.dev").success).toBe(
			true,
		);
		for (const bad of ["../Dockerfile", "/etc/passwd", "a//b", "./x", ""]) {
			expect(DockerfilePath.safeParse(bad).success).toBe(false);
		}
	});
});

describe("inputs and states", () => {
	test("ImageBuildState lists the six states", () => {
		expect(ImageBuildState.options).toEqual([
			"queued",
			"running",
			"succeeded",
			"failed",
			"cancelled",
			"removed",
		]);
	});
	test("create and update inputs carry the name rule", () => {
		expect(ImageProjectCreateInput.safeParse({ name: "My App" }).success).toBe(
			false,
		);
		expect(ImageProjectCreateInput.safeParse({ name: "my-app" }).success).toBe(
			true,
		);
		expect(
			ImageProjectUpdateInput.safeParse({
				name: "my-app",
				dockerfile: "Dockerfile",
				buildArgs: { A: "1" },
			}).success,
		).toBe(true);
		expect(
			ImageProjectUpdateInput.safeParse({
				name: "my-app",
				dockerfile: "../x",
				buildArgs: {},
			}).success,
		).toBe(false);
	});
	test("UseAsLatestInput takes a positive build number", () => {
		expect(UseAsLatestInput.safeParse({ name: "ab", number: 1 }).success).toBe(
			true,
		);
		expect(UseAsLatestInput.safeParse({ name: "ab", number: 0 }).success).toBe(
			false,
		);
	});
});

describe("local image refs", () => {
	test("localImageRef builds the tag of a project", () => {
		expect(localImageRef("hello", "latest")).toBe("local/hello:latest");
		expect(localImageRef("hello", "b3")).toBe("local/hello:b3");
	});
	test("isLocalImageRef is true for a literal local/ prefix only", () => {
		expect(isLocalImageRef("local/hello:latest")).toBe(true);
		expect(isLocalImageRef("local/hello")).toBe(true);
		expect(isLocalImageRef("docker.io/local/hello")).toBe(false);
		expect(isLocalImageRef("locally/hello")).toBe(false);
		expect(isLocalImageRef("Local/hello")).toBe(false);
	});
	test("the iCloud worker's name is neod's, with any tag or digest, and no other", () => {
		for (const ref of [
			"local/neo-icloud",
			"local/neo-icloud:3beb8d00b25a",
			`local/neo-icloud@sha256:${"a".repeat(64)}`,
			// Docker reads these as the same image
			"docker.io/local/neo-icloud:1",
			"index.docker.io/local/neo-icloud",
			`registry-1.docker.io/local/neo-icloud@sha256:${"a".repeat(64)}`,
			"docker.io/library/local/neo-icloud",
		])
			expect(isNeoWorkerImageRef(ref), ref).toBe(true);
		for (const ref of [
			"local/neo-icloud-x:1",
			"docker.io/local/neo-icloud-x:1",
			"ghcr.io/local/neo-icloud:1",
			"neo-icloud",
		])
			expect(isNeoWorkerImageRef(ref), ref).toBe(false);
		expect(
			ImageProjectCreateInput.safeParse({ name: "neo-icloud" }).success,
		).toBe(false);
		expect(ImageProjectNameNotNeos.safeParse("neo-icloud").success).toBe(false);
		expect(ImageProjectNameNotNeos.safeParse("neo-icloud2").success).toBe(true);
	});
	test("the limits are named", () => {
		expect(IMAGE_PROJECTS.KEEP_BUILDS).toBe(5);
		expect(IMAGE_PROJECTS.FOLDER).toBe(".images");
	});
});
