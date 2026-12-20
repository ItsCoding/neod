import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ComposeProject } from "../ports.js";
import { createMockDocker } from "./docker.js";

const JELLYFIN = "jellyfin/jellyfin:10.10.3";

const dirs: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function project(name: string, image: string): ComposeProject {
	const directory = mkdtempSync(join(tmpdir(), "neo-t-unhealthy-"));
	dirs.push(directory);
	writeFileSync(
		join(directory, "compose.yaml"),
		`services:\n  app:\n    image: ${image}\n`,
	);
	return {
		name,
		directory,
		files: [join(directory, "compose.yaml")],
		envFiles: [],
	};
}

async function up(
	docker: ReturnType<typeof createMockDocker>,
	p: ComposeProject,
) {
	await docker.compose.up(p, {
		onLine: () => {},
		pull: "missing",
		signal: new AbortController().signal,
	} as never);
}

const healthOf = async (
	docker: ReturnType<typeof createMockDocker>,
	name: string,
) =>
	(await docker.containers({ all: true })).find((c) => c.project === name)
		?.health;

describe("NEO_MOCK_UNHEALTHY_IMAGES", () => {
	test("a container made from the updated digest of a listed tag is unhealthy; one from the old digest is not", async () => {
		const docker = createMockDocker({ unhealthyImages: [JELLYFIN] });
		const p = project("web", JELLYFIN);
		await up(docker, p);
		expect(await healthOf(docker, "web")).toBeNull();
		// the update: the registry has a newer digest for the tag, pulling takes it, the next up recreates the container
		await docker.pullImage(JELLYFIN, { onLine: () => {} } as never);
		await up(docker, p);
		expect(await healthOf(docker, "web")).toBe("unhealthy");
	});

	test("the digest the tag had before the update still resolves, so a rollback pinned to it makes a healthy container", async () => {
		const docker = createMockDocker({ unhealthyImages: [JELLYFIN] });
		const before = (await docker.images()).find((i) =>
			i.repoTags.includes(JELLYFIN),
		)?.repoDigests[0];
		expect(before).toMatch(/@sha256:/);
		await docker.pullImage(JELLYFIN, { onLine: () => {} } as never);
		const after = (await docker.images()).find((i) =>
			i.repoTags.includes(JELLYFIN),
		)?.repoDigests;
		// the new digest comes first, the old one is still there
		expect(after?.[0]).not.toBe(before);
		expect(after).toContain(before);
		const pinned = project("web", before as string);
		await up(docker, pinned);
		expect(await healthOf(docker, "web")).toBeNull();
		// the tag, on the other hand, is the bad release now
		const tagged = project("web2", JELLYFIN);
		await up(docker, tagged);
		expect(await healthOf(docker, "web2")).toBe("unhealthy");
	});

	test("a tag that is not listed stays healthy after the update", async () => {
		const docker = createMockDocker({
			unhealthyImages: ["other/image:1"],
		});
		const p = project("web", JELLYFIN);
		await up(docker, p);
		await docker.pullImage(JELLYFIN, { onLine: () => {} } as never);
		await up(docker, p);
		expect(await healthOf(docker, "web")).toBeNull();
	});

	test("the list is read from the environment once, when the mock is made", async () => {
		vi.stubEnv("NEO_MOCK_UNHEALTHY_IMAGES", ` ${JELLYFIN}, other/image:1 `);
		const docker = createMockDocker();
		vi.stubEnv("NEO_MOCK_UNHEALTHY_IMAGES", "");
		const p = project("web", JELLYFIN);
		await up(docker, p);
		await docker.pullImage(JELLYFIN, { onLine: () => {} } as never);
		await up(docker, p);
		expect(await healthOf(docker, "web")).toBe("unhealthy");
	});

	test("without the knob the update leaves the container as it was", async () => {
		const docker = createMockDocker();
		const p = project("web", JELLYFIN);
		await up(docker, p);
		await docker.pullImage(JELLYFIN, { onLine: () => {} } as never);
		await up(docker, p);
		expect(await healthOf(docker, "web")).toBeNull();
	});
});
