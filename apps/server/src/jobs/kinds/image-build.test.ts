import { execFileSync } from "node:child_process";
import { existsSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import {
	type ImageHarness,
	imageHarness,
	put,
} from "../../docker/image-projects/test-support.js";
import { opId, waitFor } from "../../stacks/test-support.js";
import { ImageBuildParams } from "./image-build.js";

let h: ImageHarness | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
});

const folder = (name: string) => join(h?.dirs.projects ?? "", ".images", name);

describe("image.build parameters", () => {
	test("never name the iCloud worker's image", () => {
		const params = {
			projectId: "p",
			number: 1,
			dockerfile: "Dockerfile",
			buildArgs: {},
		};
		expect(
			ImageBuildParams.safeParse({ ...params, name: "neo-icloud" }).success,
		).toBe(false);
		expect(
			ImageBuildParams.safeParse({ ...params, name: "hello" }).success,
		).toBe(true);
	});
});

/** Lets a test hold the builds of the mock driver and let them go one by one. */
function gate() {
	const docker = h?.host.docker;
	if (!docker) throw new Error("no harness");
	const original = docker.buildImage.bind(docker);
	const waiting: { release(): void; fail(error: Error): void }[] = [];
	let calls = 0;
	docker.buildImage = async (spec, opts) => {
		calls++;
		await new Promise<void>((resolve, reject) => {
			const entry = { release: resolve, fail: reject };
			waiting.push(entry);
			opts.signal?.addEventListener("abort", () => {
				const at = waiting.indexOf(entry);
				if (at >= 0) waiting.splice(at, 1);
				reject(new NeoError("INTERNAL", "the build was cancelled"));
			});
		});
		return original(spec, opts);
	};
	return {
		get calls() {
			return calls;
		},
		release: () => waiting.shift()?.release(),
		fail: (message: string) =>
			waiting.shift()?.fail(new NeoError("INVALID", message)),
	};
}

async function done(number: number, name = "hello") {
	const project = h?.store.byName(name);
	await waitFor(() => {
		const row = h?.store.build(project?.id ?? "", number);
		return row !== null && !["queued", "running"].includes(row?.state ?? "");
	}, `build ${number} to end`);
	const row = h?.store.build(project?.id ?? "", number);
	if (row?.jobId) await h?.jobs.ended(row.jobId);
	return h?.store.build(project?.id ?? "", number);
}

async function buildOnce(name: string, message: string) {
	put(folder(name), { "msg.txt": message });
	const queued = await h?.images.build(name);
	return done(queued?.number ?? 0, name);
}

const gitIn = (id: string, ...args: string[]) =>
	execFileSync("git", args, {
		env: {
			PATH: process.env.PATH ?? "",
			GIT_DIR: join(h?.dirs.state ?? "", ".images", id, "files.git"),
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
		},
		encoding: "utf8",
	}).trim();

describe("image.build", () => {
	test("a build snapshots the files, tags both refs and stores the image id", async () => {
		h = imageHarness();
		const project = await h.images.create("hello");
		put(folder("hello"), {
			"msg.txt": "one",
			".env": "A=1",
			"compose.yaml": "x",
		});
		const queued = await h.images.build("hello");
		expect(queued).toMatchObject({ number: 1 });
		const row = await done(1);
		expect(row).toMatchObject({
			state: "succeeded",
			filesNote: null,
			error: null,
		});
		expect(row?.filesCommit).toMatch(/^[0-9a-f]{40}$/);
		expect(row?.imageId).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(row?.sizeBytes).toBeGreaterThan(0);
		expect(row?.startedAt).not.toBeNull();
		expect(row?.finishedAt).not.toBeNull();
		const tags = Object.fromEntries(
			(await h.host.docker.images()).flatMap((i) =>
				i.repoTags.map((t) => [t, i.id]),
			),
		);
		expect(tags["local/hello:b1"]).toBe(row?.imageId);
		expect(tags["local/hello:latest"]).toBe(row?.imageId);
		// the snapshot has every file of the folder: nothing of a project folder is a stack's own file
		expect(
			gitIn(project.id, "ls-tree", "-r", "--name-only", "refs/neo/b1")
				.split("\n")
				.sort(),
		).toEqual([".env", "Dockerfile", "compose.yaml", "msg.txt"]);
		const job = h.jobs.get(row?.jobId ?? "");
		expect(job).toMatchObject({
			kind: "image.build",
			state: "succeeded",
			target: "local/hello",
		});
		expect(job?.steps.map((s) => [s.label, s.state])).toEqual([
			["Snapshot files", "done"],
			["Build", "done"],
			["Tag", "done"],
		]);
		expect(
			h.jobs.logLines(row?.jobId ?? "", 0, 100, true).lines.join("\n"),
		).toContain("load build definition");
	});

	test("the build arguments reach the driver, the snapshot of the next build is compared with the first", async () => {
		h = imageHarness();
		await h.images.create("hello");
		await h.images.update("hello", {
			dockerfile: "Dockerfile",
			buildArgs: { VERSION: "9" },
		});
		const seen: Record<string, string>[] = [];
		const driver = h.host.docker;
		const original = driver.buildImage.bind(driver);
		driver.buildImage = async (spec, opts) => {
			seen.push(spec.buildArgs);
			return original(spec, opts);
		};
		await buildOnce("hello", "one");
		expect(seen).toEqual([{ VERSION: "9" }]);
		await buildOnce("hello", "two");
		const second = h.store.builds(h.store.byName("hello")?.id ?? "")[0];
		expect(second?.filesCommit).toMatch(/^[0-9a-f]{40}$/);
		expect(
			h.jobs.logLines(second?.jobId ?? "", 0, 100, true).lines.join("\n"),
		).toContain("1 changed");
	});

	test("a second build while one runs stays queued and starts after the first ends, across projects", async () => {
		h = imageHarness();
		await h.images.create("hello");
		await h.images.create("other");
		const hold = gate();
		put(folder("hello"), { "msg.txt": "one" });
		put(folder("other"), { "msg.txt": "other" });
		const first = await h.images.build("hello");
		const second = await h.images.build("other");
		const third = await h.images.build("hello");
		expect(first.state).toBe("running");
		expect(second.state).toBe("queued");
		expect(third.state).toBe("queued");
		expect(third.number).toBe(2);
		await waitFor(() => hold.calls === 1, "the first build to reach Docker");
		expect(hold.calls).toBe(1);
		expect(h.jobs.list({ active: true, kind: "image.build" })).toHaveLength(1);
		hold.release();
		await waitFor(() => hold.calls === 2, "the second build to start");
		expect((await done(1))?.state).toBe("succeeded");
		expect(h.store.build(h.store.byName("other")?.id ?? "", 1)?.state).toBe(
			"running",
		);
		expect(h.store.build(h.store.byName("hello")?.id ?? "", 2)?.state).toBe(
			"queued",
		);
		hold.release();
		await waitFor(() => hold.calls === 3, "the third build to start");
		hold.release();
		expect((await done(2))?.state).toBe("succeeded");
		expect((await done(1, "other"))?.state).toBe("succeeded");
	});

	test("a failing build is failed with the error, and the queue goes on", async () => {
		h = imageHarness();
		await h.images.create("hello");
		const hold = gate();
		put(folder("hello"), { "msg.txt": "one" });
		await h.images.build("hello");
		await h.images.build("hello");
		await waitFor(() => hold.calls === 1, "the first build to start");
		hold.fail('process "/bin/sh -c false" did not complete successfully');
		const failed = await done(1);
		expect(failed).toMatchObject({
			state: "failed",
			error: 'process "/bin/sh -c false" did not complete successfully',
			imageId: null,
		});
		expect(failed?.finishedAt).not.toBeNull();
		expect(h.jobs.get(failed?.jobId ?? "")?.state).toBe("failed");
		await waitFor(() => hold.calls === 2, "the next build to start");
		hold.release();
		expect((await done(2))?.state).toBe("succeeded");
		// the failed build left no tag
		const tags = (await h.host.docker.images()).flatMap((i) => i.repoTags);
		expect(tags).not.toContain("local/hello:b1");
		expect(tags).toContain("local/hello:b2");
	});

	test("the error of a failed build is the last useful line, cut to 300 characters", async () => {
		h = imageHarness();
		await h.images.create("hello");
		const hold = gate();
		await h.images.build("hello");
		await waitFor(() => hold.calls === 1, "the build to start");
		hold.fail(`${"x".repeat(400)}`);
		const failed = await done(1);
		expect(failed?.error).toHaveLength(300);
	});

	test("a Dockerfile that became a link while the build waited fails the build, never reaches Docker", async () => {
		h = imageHarness();
		await h.images.create("hello");
		const hold = gate();
		await h.images.build("hello");
		const waiting = await h.images.build("hello");
		await waitFor(() => hold.calls === 1, "the first build to start");
		put(h.dirs.base, { "secret.txt": "x" });
		rmSync(join(folder("hello"), "Dockerfile"));
		symlinkSync(
			join(h.dirs.base, "secret.txt"),
			join(folder("hello"), "Dockerfile"),
		);
		hold.release();
		const row = await done(waiting.number);
		expect(row?.state).toBe("failed");
		expect(row?.error).toMatch(/link/);
		expect(hold.calls).toBe(1);
	});

	// final review M-3: Docker's CLI never asks for the network.host entitlement here (verified: `RUN --network=host` fails with
	// "network.host is not allowed" on Docker 29.9 without `--allow`); a Dockerfile that asks for it is refused before Docker runs too
	test("a Dockerfile that asks for the host network fails the build and never reaches Docker", async () => {
		h = imageHarness();
		await h.images.create("hello");
		const hold = gate();
		put(folder("hello"), {
			Dockerfile:
				"FROM busybox:1.36\nRUN --network=host wget -qO- http://127.0.0.1:9000/\n",
		});
		const queued = await h.images.build("hello");
		const row = await done(queued.number);
		expect(row?.state).toBe("failed");
		expect(row?.error).toBe(
			"The Dockerfile asks for the host network (RUN --network=host); builds here never get it",
		);
		expect(hold.calls).toBe(0);
	});

	test("a snapshot over the cap sets files_note and the build still succeeds", async () => {
		h = imageHarness({ jobDeps: { filesMaxBytes: 10 } });
		const project = await h.images.create("hello");
		put(folder("hello"), { "big.bin": "x".repeat(100) });
		await h.images.build("hello");
		const row = await done(1);
		expect(row?.state).toBe("succeeded");
		expect(row?.filesCommit).toBeNull();
		expect(row?.filesNote).toMatch(/\S/);
		expect(row?.imageId).not.toBeNull();
		expect(
			existsSync(join(h.dirs.state, ".images", project.id, "files.git")),
		).toBe(false);
	});

	test("cancelling the job ends the build as cancelled and the next one starts", async () => {
		h = imageHarness();
		await h.images.create("hello");
		const hold = gate();
		put(folder("hello"), { "msg.txt": "one" });
		await h.images.build("hello");
		await h.images.build("hello");
		await waitFor(() => hold.calls === 1, "the first build to start");
		const job = h.jobs.list({ active: true, kind: "image.build" })[0];
		await h.jobs.cancel(job?.id ?? "");
		const cancelled = await done(1);
		expect(cancelled?.state).toBe("cancelled");
		await waitFor(() => hold.calls === 2, "the next build to start");
		hold.release();
		expect((await done(2))?.state).toBe("succeeded");
	});
});

describe("retention", () => {
	test("keeps 5 builds plus the one a deployed stack names, removes the tags and refs of the rest", async () => {
		h = imageHarness();
		const project = await h.images.create("hello");
		await buildOnce("hello", "m1");
		// a stack pins build 1 by its tag
		await h.service.create({
			opId: opId(),
			name: "pinned",
			source: { kind: "inline" },
			compose:
				"services:\n  web:\n    image: local/hello:b1\n    pull_policy: never\n    command: sleep 3600\n",
			tags: [],
			description: "",
			env: [],
			internal: null,
			publicHostname: null,
			deploy: false,
		} as never);
		const deploy = await h.service.deploy({
			name: "pinned",
			opId: opId(),
			acknowledge: [],
		});
		await h.jobs.ended(deploy.jobId);
		await waitFor(
			() => !h?.service.busyByName().has("pinned"),
			"the stack to be idle",
		);
		for (const n of [2, 3, 4, 5, 6, 7]) await buildOnce("hello", `m${n}`);
		const states = h.store
			.builds(project.id)
			.map((b) => [b.number, b.state])
			.reverse();
		expect(states).toEqual([
			[1, "succeeded"],
			[2, "removed"],
			[3, "succeeded"],
			[4, "succeeded"],
			[5, "succeeded"],
			[6, "succeeded"],
			[7, "succeeded"],
		]);
		const tags = (await h.host.docker.images()).flatMap((i) => i.repoTags);
		expect(tags).not.toContain("local/hello:b2");
		for (const n of [1, 3, 4, 5, 6, 7])
			expect(tags).toContain(`local/hello:b${n}`);
		expect(tags).toContain("local/hello:latest");
		const refs = gitIn(project.id, "for-each-ref", "--format=%(refname)")
			.split("\n")
			.sort();
		expect(refs).toEqual(
			[1, 3, 4, 5, 6, 7].map((n) => `refs/neo/b${n}`).sort(),
		);
	});

	test("a build whose image a running container uses stays", async () => {
		h = imageHarness();
		const project = await h.images.create("hello");
		await buildOnce("hello", "m1");
		// a container neo does not manage runs build 1's image under the :latest tag
		const outside = join(h.dirs.base, "outside");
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
		for (const n of [2, 3, 4, 5, 6, 7]) await buildOnce("hello", `m${n}`);
		const states = Object.fromEntries(
			h.store.builds(project.id).map((b) => [b.number, b.state]),
		);
		expect(states).toMatchObject({ 1: "succeeded", 2: "removed" });
	});
});

describe("the queue after a restart", () => {
	test("a running row without a live job is failed and the queued builds start", async () => {
		h = imageHarness();
		const project = await h.images.create("hello");
		put(folder("hello"), { "msg.txt": "one" });
		h.store.insertBuild({
			id: "aaaaaaaaaaaa",
			projectId: project.id,
			number: 1,
			state: "running",
			startedAt: 1,
			finishedAt: null,
			imageId: null,
			sizeBytes: null,
			filesCommit: null,
			filesNote: null,
			jobId: null,
			error: null,
		});
		h.store.insertBuild({
			id: "bbbbbbbbbbbb",
			projectId: project.id,
			number: 2,
			state: "queued",
			startedAt: null,
			finishedAt: null,
			imageId: null,
			sizeBytes: null,
			filesCommit: null,
			filesNote: null,
			jobId: null,
			error: null,
		});
		await h.images.settle();
		expect(h.store.build(project.id, 1)).toMatchObject({ state: "failed" });
		expect(h.store.build(project.id, 1)?.error).toMatch(/restarted/);
		expect((await done(2))?.state).toBe("succeeded");
	});
});

describe("use as latest", () => {
	test("moves :latest to a succeeded build and asks the update check about it", async () => {
		h = imageHarness();
		const project = await h.images.create("hello");
		const first = await buildOnce("hello", "one");
		const second = await buildOnce("hello", "two");
		expect((await h.images.get("hello"))?.latest?.number).toBe(2);
		const view = await h.images.useAsLatest("hello", 1);
		expect(view.latest).toEqual({ number: 1, imageId: first?.imageId });
		const tags = Object.fromEntries(
			(await h.host.docker.images()).flatMap((i) =>
				i.repoTags.map((t) => [t, i.id]),
			),
		);
		expect(tags["local/hello:latest"]).toBe(first?.imageId);
		expect(tags["local/hello:b2"]).toBe(second?.imageId);
		expect(h.checked).toContain("local/hello:latest");
		expect(
			(await h.images.builds("hello")).map((b) => [b.number, b.isLatest]),
		).toEqual([
			[2, false],
			[1, true],
		]);
		expect(project.id).toBeTruthy();
	});

	test("refuses a failed, queued, removed or unknown build", async () => {
		h = imageHarness();
		const project = await h.images.create("hello");
		await buildOnce("hello", "one");
		const row = (number: number, state: "failed" | "queued" | "removed") =>
			h?.store.insertBuild({
				id: `id${number}`.padEnd(12, "0"),
				projectId: project.id,
				number,
				state,
				startedAt: null,
				finishedAt: null,
				imageId: state === "removed" ? `sha256:${"e".repeat(64)}` : null,
				sizeBytes: null,
				filesCommit: null,
				filesNote: null,
				jobId: null,
				error: null,
			});
		row(2, "failed");
		row(3, "queued");
		row(4, "removed");
		// the queued row would start; hold the queue by a running one
		for (const number of [2, 3, 4]) {
			await expect(h.images.useAsLatest("hello", number)).rejects.toMatchObject(
				{
					code: "CONFLICT",
				},
			);
		}
		await expect(h.images.useAsLatest("hello", 99)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(h.images.useAsLatest("nope", 1)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("a build whose tag is gone from Docker is refused", async () => {
		h = imageHarness();
		await h.images.create("hello");
		await buildOnce("hello", "one");
		await h.host.docker.removeImageTag("local/hello:b1").catch(() => {});
		await buildOnce("hello", "two");
		await expect(h.images.useAsLatest("hello", 1)).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});
});
