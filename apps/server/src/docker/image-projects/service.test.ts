import {
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { inlineInput, opId, waitFor } from "../../stacks/test-support.js";
import { type ImageHarness, imageHarness, put } from "./test-support.js";

let h: ImageHarness;
beforeEach(() => {
	h = imageHarness();
});
afterEach(async () => {
	await h.close();
});

const folder = (name: string) => join(h.dirs.projects, ".images", name);

/** Builds `local/<name>:<tag>` on the mock host from a folder with the given files (the driver, as a job would). */
async function build(name: string, tag: string, files: Record<string, string>) {
	const dir = join(h.dirs.base, `ctx-${name}-${tag}`);
	put(dir, { Dockerfile: "FROM debian:13-slim\n", ...files });
	return h.host.docker.buildImage(
		{
			context: dir,
			dockerfile: "Dockerfile",
			tags: [`local/${name}:${tag}`],
			buildArgs: {},
		},
		{},
	);
}

async function deployStack(name: string, image: string) {
	await h.service.create(
		inlineInput(name, {
			compose: `services:\n  web:\n    image: ${image}\n    pull_policy: never\n    command: sleep 3600\n`,
		}),
	);
	const result = await h.service.deploy({
		name,
		opId: opId(),
		acknowledge: [],
	});
	await h.jobs.ended(result.jobId);
	await waitFor(
		() => !h.service.busyByName().has(name),
		"the stack to be idle",
	);
}

describe("ImageProjectService.create", () => {
	test("makes the folders (2775), a starter Dockerfile (0664) and the row", async () => {
		const project = await h.images.create("hello");
		expect(project).toMatchObject({
			name: "hello",
			dockerfile: "Dockerfile",
			buildArgs: {},
			latest: null,
			staleStacks: [],
		});
		expect(statSync(join(h.dirs.projects, ".images")).mode & 0o7777).toBe(
			0o2775,
		);
		expect(statSync(folder("hello")).mode & 0o7777).toBe(0o2775);
		const dockerfile = join(folder("hello"), "Dockerfile");
		expect(statSync(dockerfile).mode & 0o777).toBe(0o664);
		expect(readFileSync(dockerfile, "utf8")).toBe(
			"# Build context: the files of this folder. Edit this file in the Files tab.\nFROM debian:13-slim\n",
		);
		expect(project.baseImage).toEqual({
			ref: "debian:13-slim",
			updateAvailable: false,
		});
	});

	test("refuses a taken name and a folder that is already there, and leaves the folder alone", async () => {
		await h.images.create("hello");
		await expect(h.images.create("hello")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		mkdirSync(folder("other"), { recursive: true });
		writeFileSync(join(folder("other"), "keep.txt"), "mine");
		await expect(h.images.create("other")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(readFileSync(join(folder("other"), "keep.txt"), "utf8")).toBe(
			"mine",
		);
	});

	test("refuses a name that is not an image project name", async () => {
		for (const bad of ["My App", ".images", "-a", "a/b", ""]) {
			await expect(h.images.create(bad)).rejects.toMatchObject({
				code: "INVALID",
			});
		}
	});
});

describe("list, get and the view", () => {
	test("list is sorted by name and get is null for an unknown name", async () => {
		await h.images.create("zeta");
		await h.images.create("alpha");
		expect((await h.images.list()).map((p) => p.name)).toEqual([
			"alpha",
			"zeta",
		]);
		expect(await h.images.get("nope")).toBeNull();
	});

	test("baseImage follows the Dockerfile on disk and the update status of the base", async () => {
		await h.images.create("hello");
		writeFileSync(
			join(folder("hello"), "Dockerfile"),
			"ARG V=13\nFROM debian:${V}-slim AS app\n",
		);
		h.status.set("debian:13-slim", { available: true });
		expect((await h.images.get("hello"))?.baseImage).toEqual({
			ref: "debian:13-slim",
			updateAvailable: true,
		});
		writeFileSync(join(folder("hello"), "Dockerfile"), "FROM scratch\n");
		expect((await h.images.get("hello"))?.baseImage).toBeNull();
	});

	test("latest is the build whose image local/<name>:latest points to", async () => {
		const project = await h.images.create("hello");
		const first = await build("hello", "b1", { "a.txt": "1" });
		const second = await build("hello", "latest", { "a.txt": "2" });
		h.store.insertBuild({
			id: "build00000a1",
			projectId: h.store.byName("hello")?.id ?? "",
			number: 1,
			state: "succeeded",
			startedAt: 1,
			finishedAt: 2,
			imageId: first.imageId,
			sizeBytes: 10,
			filesCommit: null,
			filesNote: null,
			jobId: null,
			error: null,
		});
		h.store.insertBuild({
			id: "build00000a2",
			projectId: project.id,
			number: 2,
			state: "succeeded",
			startedAt: 3,
			finishedAt: 4,
			imageId: second.imageId,
			sizeBytes: 10,
			filesCommit: null,
			filesNote: null,
			jobId: null,
			error: null,
		});
		expect((await h.images.get("hello"))?.latest).toEqual({
			number: 2,
			imageId: second.imageId,
		});
		const builds = await h.images.builds("hello");
		expect(builds.map((b) => [b.number, b.isLatest])).toEqual([
			[2, true],
			[1, false],
		]);
	});
});

describe("the base images", () => {
	test("baseRefs lists the base image of every project once, for the registry pass", async () => {
		await h.images.create("aa");
		await h.images.create("bb");
		await h.images.create("cc");
		writeFileSync(join(folder("bb"), "Dockerfile"), "FROM alpine:3.20\n");
		writeFileSync(join(folder("cc"), "Dockerfile"), "FROM scratch\n");
		expect(await h.images.baseRefs()).toEqual([
			"alpine:3.20",
			"debian:13-slim",
		]);
	});

	test("a build that succeeded asks the update check about :latest, so the stacks show the badge at once", async () => {
		await h.images.create("hello");
		await h.images.build("hello");
		await waitFor(
			() =>
				h.store.build(h.store.byName("hello")?.id ?? "", 1)?.state ===
				"succeeded",
			"the build",
		);
		await waitFor(
			() => h.checked.includes("local/hello:latest"),
			"the update check after the build",
		);
	});
});

describe("update", () => {
	test("stores the Dockerfile path and the build args", async () => {
		await h.images.create("hello");
		put(folder("hello"), { "docker/Dockerfile.dev": "FROM alpine:3.20\n" });
		const updated = await h.images.update("hello", {
			dockerfile: "docker/Dockerfile.dev",
			buildArgs: { VERSION: "1.2" },
		});
		expect(updated).toMatchObject({
			dockerfile: "docker/Dockerfile.dev",
			buildArgs: { VERSION: "1.2" },
		});
		expect(updated.baseImage?.ref).toBe("alpine:3.20");
		expect(h.store.byName("hello")?.updatedAt).toBe(h.now.value);
	});

	test("refuses a Dockerfile outside the folder, a missing one, a folder and a link", async () => {
		await h.images.create("hello");
		put(h.dirs.base, { "outside/Dockerfile": "FROM alpine\n" });
		symlinkSync(
			join(h.dirs.base, "outside", "Dockerfile"),
			join(folder("hello"), "linked"),
		);
		symlinkSync(join(h.dirs.base, "outside"), join(folder("hello"), "dir"));
		mkdirSync(join(folder("hello"), "sub"));
		for (const dockerfile of [
			"../Dockerfile",
			"/etc/passwd",
			"missing",
			"sub",
			"linked",
			"dir/Dockerfile",
		]) {
			await expect(
				h.images.update("hello", { dockerfile, buildArgs: {} }),
			).rejects.toMatchObject({ code: "INVALID" });
		}
		expect(h.store.byName("hello")?.dockerfile).toBe("Dockerfile");
	});

	test("refuses a Dockerfile that was replaced by a link after the project was made", async () => {
		await h.images.create("hello");
		put(h.dirs.base, { "secret.txt": "x" });
		const path = join(folder("hello"), "Dockerfile");
		writeFileSync(`${path}.bak`, "");
		// rename over the Dockerfile with a link, as a container with a writable bind could
		symlinkSync(join(h.dirs.base, "secret.txt"), `${path}.lnk`);
		const { renameSync } = await import("node:fs");
		renameSync(`${path}.lnk`, path);
		await expect(
			h.images.update("hello", { dockerfile: "Dockerfile", buildArgs: {} }),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	// M-9: .images and the project's folder are in a folder that containers with the stacks folder mounted can write to
	describe("a link planted as .images or as the project folder", () => {
		test("create refuses a .images that is a link and writes nothing where it points", async () => {
			const away = join(h.dirs.base, "away");
			mkdirSync(away, { recursive: true });
			symlinkSync(away, join(h.dirs.projects, ".images"));
			await expect(h.images.create("hello")).rejects.toMatchObject({
				code: "INVALID",
			});
			expect(existsSync(join(away, "hello"))).toBe(false);
			expect(h.store.byName("hello")).toBeNull();
		});

		test("delete refuses a .images that is a link and removes nothing where it points", async () => {
			await h.images.create("hello");
			const away = join(h.dirs.base, "away");
			put(away, { "hello/keep.txt": "keep" });
			const root = join(h.dirs.projects, ".images");
			const { renameSync } = await import("node:fs");
			renameSync(root, `${root}.real`);
			symlinkSync(away, root);
			await expect(h.images.delete("hello")).rejects.toMatchObject({
				code: "INVALID",
			});
			expect(existsSync(join(away, "hello", "keep.txt"))).toBe(true);
			expect(h.store.byName("hello")).not.toBeNull();
		});

		test("update and build refuse a project folder that is a link", async () => {
			await h.images.create("hello");
			const away = join(h.dirs.base, "away");
			put(away, { Dockerfile: "FROM alpine\n" });
			const { renameSync, rmSync } = await import("node:fs");
			renameSync(folder("hello"), `${folder("hello")}.real`);
			symlinkSync(away, folder("hello"));
			await expect(
				h.images.update("hello", { dockerfile: "Dockerfile", buildArgs: {} }),
			).rejects.toMatchObject({ code: "INVALID" });
			await expect(h.images.build("hello")).rejects.toMatchObject({
				code: "INVALID",
			});
			rmSync(folder("hello"));
		});
	});

	test("an unknown project is NOT_FOUND", async () => {
		await expect(
			h.images.update("nope", { dockerfile: "Dockerfile", buildArgs: {} }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("staleStacks", () => {
	test("a stack on local/<name>:latest whose container runs an older build is stale until it is deployed again", async () => {
		await h.images.create("hello");
		await build("hello", "latest", { "msg.txt": "one" });
		await deployStack("shop", "local/hello:latest");
		expect(await h.images.staleStacks("hello")).toEqual([]);

		await build("hello", "latest", { "msg.txt": "two" });
		expect(await h.images.staleStacks("hello")).toEqual(["shop"]);
		expect((await h.images.get("hello"))?.staleStacks).toEqual(["shop"]);

		const result = await h.service.deploy({
			name: "shop",
			opId: opId(),
			acknowledge: [],
		});
		await h.jobs.ended(result.jobId);
		await waitFor(
			() => !h.service.busyByName().has("shop"),
			"the stack to be idle",
		);
		expect(await h.images.staleStacks("hello")).toEqual([]);
	});

	// N-3: the stored row (read by the auto policy and the maintenance view) must not say "newer build" after the redeploy
	test("a deploy that succeeded asks the update check about the local images it runs, so the stored badge goes with the redeploy", async () => {
		await h.images.create("hello");
		await build("hello", "latest", { "msg.txt": "one" });
		await deployStack("shop", "local/hello:latest");
		await deployStack("other", "busybox:1.36");
		h.checked.length = 0;
		await build("hello", "latest", { "msg.txt": "two" });
		const result = await h.service.deploy({
			name: "shop",
			opId: opId(),
			acknowledge: [],
		});
		await h.jobs.ended(result.jobId);
		await waitFor(
			() => h.checked.includes("local/hello:latest"),
			"the update check after the deploy",
		);
		// only the local images of the stack that was deployed
		expect(h.checked).toEqual(["local/hello:latest"]);
	});

	test("a stack on another image or on a b<N> tag is not listed", async () => {
		await h.images.create("hello");
		await build("hello", "latest", { "msg.txt": "one" });
		await build("hello", "b1", { "msg.txt": "one" });
		await deployStack("pinned", "local/hello:b1");
		await deployStack("other", "busybox:1.36");
		await build("hello", "latest", { "msg.txt": "two" });
		expect(await h.images.staleStacks("hello")).toEqual([]);
	});
});

describe("delete", () => {
	test("refuses while a deployed stack uses local/<name> and names the stack", async () => {
		await h.images.create("hello");
		await build("hello", "latest", { "msg.txt": "one" });
		await deployStack("shop", "local/hello:latest");
		await expect(h.images.delete("hello")).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("shop"),
		});
		expect(h.store.byName("hello")).not.toBeNull();
		expect(existsSync(folder("hello"))).toBe(true);
	});

	test("refuses while a running container runs an image the project built, even after the tag moved", async () => {
		await h.images.create("hello");
		const built = await build("hello", "latest", { "msg.txt": "one" });
		const id = h.store.byName("hello")?.id ?? "";
		h.store.insertBuild({
			id: "build00000b1",
			projectId: id,
			number: 1,
			state: "succeeded",
			startedAt: 1,
			finishedAt: 2,
			imageId: built.imageId,
			sizeBytes: 1,
			filesCommit: null,
			filesNote: null,
			jobId: null,
			error: null,
		});
		// a project neo does not manage: no revision names the image, a container still runs it
		const outside = join(h.dirs.base, "outside-project");
		put(outside, {
			"compose.yaml":
				"services:\n  web:\n    image: local/hello:latest\n    command: sleep 3600\n",
		});
		await h.host.docker.compose.up(
			{
				name: "outside",
				directory: outside,
				files: [join(outside, "compose.yaml")],
				envFiles: [],
			},
			{
				pull: "never",
				build: false,
				wait: false,
				waitTimeoutS: 5,
				onLine() {},
			},
		);
		await build("hello", "latest", { "msg.txt": "two" });
		await expect(h.images.delete("hello")).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("outside"),
		});
		expect(h.store.byName("hello")).not.toBeNull();
	});

	test("removes the tags, the folder, the repository and the rows otherwise", async () => {
		const project = await h.images.create("hello");
		await build("hello", "b1", { "msg.txt": "one" });
		await build("hello", "latest", { "msg.txt": "two" });
		put(folder("hello"), { "sub/file.txt": "x" });
		// a link inside the folder must not be followed when the folder goes
		put(h.dirs.base, { "precious/keep.txt": "keep" });
		symlinkSync(
			join(h.dirs.base, "precious"),
			join(folder("hello"), "sub", "link"),
		);
		const repo = join(h.dirs.state, ".images", project.id);
		mkdirSync(repo, { recursive: true });
		writeFileSync(join(repo, "marker"), "x");
		h.store.insertBuild({
			id: "build00000c1",
			projectId: project.id,
			number: 1,
			state: "failed",
			startedAt: 1,
			finishedAt: 2,
			imageId: null,
			sizeBytes: null,
			filesCommit: null,
			filesNote: null,
			jobId: null,
			error: "x",
		});
		await h.images.delete("hello");
		expect(h.store.byName("hello")).toBeNull();
		expect(h.store.builds(project.id)).toEqual([]);
		expect(existsSync(folder("hello"))).toBe(false);
		expect(existsSync(repo)).toBe(false);
		expect(
			readFileSync(join(h.dirs.base, "precious", "keep.txt"), "utf8"),
		).toBe("keep");
		const tags = (await h.host.docker.images()).flatMap((i) => i.repoTags);
		expect(tags.filter((t) => t.startsWith("local/hello:"))).toEqual([]);
	});

	test("an unknown project is NOT_FOUND", async () => {
		await expect(h.images.delete("nope")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});
