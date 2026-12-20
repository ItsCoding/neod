import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockDocker } from "@neo/host";
import { describe, expect, it, vi } from "vitest";
import {
	ensureICloudImage,
	ICLOUD_CONTEXT,
	type ImageTrust,
	type TrustedImage,
} from "./image.js";

const read = (name: string) => readFileSync(join(ICLOUD_CONTEXT, name), "utf8");

describe("the iCloud worker image", () => {
	it("has a tag that changes with its content, so an update never runs an old worker", () => {
		const hash = createHash("sha256");
		for (const name of readdirSync(ICLOUD_CONTEXT)
			.filter(
				(n) =>
					n === "Dockerfile" || n === "requirements.txt" || n.endsWith(".py"),
			)
			.sort())
			hash.update(`${name}\0${read(name)}\0`);
		// after a change in apps/server/icloud, put this value into its IMAGE_TAG
		expect(read("IMAGE_TAG").trim()).toBe(hash.digest("hex").slice(0, 12));
	});

	it("is built from a pinned base with hashed dependencies", () => {
		expect(read("Dockerfile")).toMatch(/^FROM \S+@sha256:[0-9a-f]{64}$/m);
		expect(read("Dockerfile")).toContain("--require-hashes");
		const lines = read("requirements.txt")
			.split("\n")
			.filter((l) => /^[a-z]/i.test(l));
		expect(lines.length).toBeGreaterThan(5);
		for (const line of lines) expect(line).toMatch(/^[\w.-]+==[\w.]+ \\$/);
	});
});

describe("which image runs", () => {
	const memory = (): ImageTrust & { value: TrustedImage | null } => {
		const trust = {
			value: null as TrustedImage | null,
			get: () => trust.value,
			set: (v: TrustedImage) => {
				trust.value = v;
			},
		};
		return trust;
	};
	const withContext = (extra: Record<string, string> = {}) => {
		const dir = mkdtempSync(join(tmpdir(), "neo-icloud-ctx-"));
		for (const name of ["Dockerfile", "IMAGE_TAG", "worker.py"])
			writeFileSync(
				join(dir, name),
				name === "IMAGE_TAG" ? "abc123def456" : name,
			);
		for (const [name, text] of Object.entries(extra))
			writeFileSync(join(dir, name), text);
		return dir;
	};
	/** What somebody with stack or image rights does: another image under the worker's name. */
	const hijack = async (docker: ReturnType<typeof createMockDocker>) => {
		const dir = mkdtempSync(join(tmpdir(), "neo-icloud-evil-"));
		writeFileSync(join(dir, "Dockerfile"), "FROM scratch\nCOPY evil /evil");
		writeFileSync(join(dir, "evil"), "posts the password");
		const { imageId } = await docker.buildImage(
			{
				context: dir,
				dockerfile: "Dockerfile",
				tags: ["local/neo-icloud:abc123def456"],
				buildArgs: {},
			},
			{},
		);
		return imageId;
	};

	it("is built once, recorded, and run by its ID", async () => {
		const docker = createMockDocker();
		const trust = memory();
		const context = withContext();
		const build = vi.spyOn(docker, "buildImage");
		const id = await ensureICloudImage(docker, trust, { context });
		expect(id).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(trust.value).toEqual({ tag: "abc123def456", id });
		expect(await ensureICloudImage(docker, trust, { context })).toBe(id);
		expect(build).toHaveBeenCalledTimes(1);
	});

	it("is not the image that somebody else put under the name", async () => {
		const docker = createMockDocker();
		const trust = memory();
		const context = withContext();
		const id = await ensureICloudImage(docker, trust, { context });
		const evil = await hijack(docker);
		expect(evil).not.toBe(id);
		expect(
			(await docker.images()).find((i) =>
				i.repoTags.includes("local/neo-icloud:abc123def456"),
			)?.id,
		).toBe(evil);
		const lines: string[] = [];
		expect(
			await ensureICloudImage(docker, trust, {
				context,
				onLine: (l) => lines.push(l),
			}),
		).toBe(id);
		expect(lines.join("\n")).toContain("moved to another image");
	});

	it("is not a name that somebody put there before neod built anything", async () => {
		const docker = createMockDocker();
		const context = withContext();
		const evil = await hijack(docker);
		const id = await ensureICloudImage(docker, memory(), { context });
		expect(id).not.toBe(evil);
	});

	it("is built again when the trusted image is gone, or was for another tag", async () => {
		const docker = createMockDocker();
		const trust = memory();
		const context = withContext();
		const id = await ensureICloudImage(docker, trust, { context });
		const build = vi.spyOn(docker, "buildImage");
		await docker.removeImage(id);
		await ensureICloudImage(docker, trust, { context });
		expect(build).toHaveBeenCalledTimes(1);
		// what was recorded for an older tag says nothing about this one
		trust.set({ tag: "000000000000", id });
		await ensureICloudImage(docker, trust, { context });
		expect(build).toHaveBeenCalledTimes(2);
		expect(trust.value?.tag).toBe("abc123def456");
	});

	it("takes the image of the release before the one neod recorded itself", async () => {
		const docker = createMockDocker();
		const trust = memory();
		const first = await ensureICloudImage(docker, trust, {
			context: withContext(),
		});
		// the installer then built another image for the same tag (the first had no label) and recorded it in the release
		const dir = mkdtempSync(join(tmpdir(), "neo-icloud-other-"));
		writeFileSync(join(dir, "Dockerfile"), "FROM scratch\nCOPY other /other");
		writeFileSync(join(dir, "other"), "installer's");
		const { imageId: installers } = await docker.buildImage(
			{
				context: dir,
				dockerfile: "Dockerfile",
				tags: ["local/neo-icloud:abc123def456"],
				buildArgs: {},
				labels: { "neo.icloud.tag": "abc123def456" },
			},
			{},
		);
		const context = withContext({ IMAGE_ID: installers });
		const build = vi.spyOn(docker, "buildImage");
		expect(await ensureICloudImage(docker, trust, { context })).toBe(
			installers,
		);
		expect(installers).not.toBe(first);
		expect(trust.value).toEqual({ tag: "abc123def456", id: installers });
		expect(build).not.toHaveBeenCalled();
	});

	it("labels the image it builds itself, like the installer does", async () => {
		const docker = createMockDocker();
		const id = await ensureICloudImage(docker, memory(), {
			context: withContext(),
		});
		const built = (await docker.images()).find((i) => i.id === id);
		expect(built?.labels).toEqual({ "neo.icloud.tag": "abc123def456" });
	});

	it("takes the installer's image when its ID is there, and nothing else under that name", async () => {
		const docker = createMockDocker();
		const built = await ensureICloudImage(docker, memory(), {
			context: withContext(),
		});
		const trust = memory();
		const build = vi.spyOn(docker, "buildImage");
		const context = withContext({ IMAGE_ID: `${built}\n` });
		expect(await ensureICloudImage(docker, trust, { context })).toBe(built);
		expect(trust.value).toEqual({ tag: "abc123def456", id: built });
		expect(build).not.toHaveBeenCalled();
		// an ID that is not in Docker (or not an ID) is no reason to trust a name
		const other = withContext({ IMAGE_ID: `sha256:${"0".repeat(64)}` });
		await ensureICloudImage(docker, memory(), { context: other });
		expect(build).toHaveBeenCalledTimes(1);
		const junk = withContext({ IMAGE_ID: "../../etc" });
		await ensureICloudImage(docker, memory(), { context: junk });
		expect(build).toHaveBeenCalledTimes(2);
	});
});
