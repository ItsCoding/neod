import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type BoxHarness,
	boxHarness,
	boxInput,
} from "../stacks/box-test-support.js";
import { removeOwnVolumes } from "../stacks/box-volumes.js";
import { stackLayout } from "../stacks/layout.js";
import { opId, waitFor } from "../stacks/test-support.js";

// "Remove volumes" of an app on another box (I5): it takes exactly the volumes this app made and uses. Nothing there is
// backed up, so a volume that only shares the name stays, and the job says which one stayed and why.

const image = "    image: traefik/whoami:latest\n";
const NONE = `services:\n  web:\n${image}`;
const DATA = `services:\n  web:\n${image}    volumes:\n      - data:/data\nvolumes:\n  data:\n`;
const ANON = `services:\n  web:\n${image}    volumes:\n      - /cache\n`;
const named = (def: string) =>
	`services:\n  web:\n${image}    volumes:\n      - data:/data\nvolumes:\n  data:\n${def}`;

let t: BoxHarness;
let dir: string;

beforeEach(async () => {
	t = await boxHarness();
	dir = mkdtempSync(join(tmpdir(), "neo-box-volumes-"));
});
afterEach(async () => {
	await t.close();
	rmSync(dir, { recursive: true, force: true });
});

const docker = () => t.stacks.docker;
const names = async () => (await docker().volumes()).map((v) => v.name);
const view = (jobId: string) => t.h.jobs.get(jobId);

async function ended(jobId: string) {
	await waitFor(
		() => !["queued", "running"].includes(view(jobId)?.state ?? "queued"),
		"the job's end",
	);
	return view(jobId);
}

async function deploy(name = "web") {
	const { jobId } = await t.h.service.deploy({
		name: name as never,
		opId: opId(),
		acknowledge: [],
	});
	return jobId;
}

async function app(compose: string, name = "web") {
	await t.h.service.create(boxInput(name, { compose }));
	expect(await ended(await deploy(name))).toMatchObject({ state: "succeeded" });
	await waitFor(async () => !t.h.service.busyByName().has(name), "idle");
}

async function remove(removeVolumes = true) {
	const { jobId } = await t.h.service.delete({
		name: "web" as never,
		confirm: "web",
		opId: opId(),
		removeVolumes,
		removeProjectDir: true,
	});
	return jobId;
}

/** Deletes the app with its volumes and waits until this server has forgotten it; the words of the job. */
async function deleted(removeVolumes = true): Promise<string> {
	const end = await ended(await remove(removeVolumes));
	expect(end).toMatchObject({ state: "succeeded" });
	await waitFor(
		() => t.h.service.store.byName("web") === null,
		"the rows gone",
	);
	return end?.message ?? "";
}

/** A volume that somebody else made on the box. */
const byHand = (name: string, project?: string) =>
	docker().createVolume({
		name,
		driver: "local",
		options: {},
		labels: project
			? {
					"com.docker.compose.project": project,
					"com.docker.compose.volume": name,
				}
			: {},
	});

/** A compose project that is not neod's, run by hand on the box. */
async function handProject(project: string, compose: string) {
	const file = join(dir, `${project}.yaml`);
	writeFileSync(file, compose);
	await docker().compose.up(
		{ name: project, directory: dir, files: [file], envFiles: [] },
		{
			pull: "missing",
			build: false,
			wait: false,
			waitTimeoutS: 1,
			onLine: () => {},
		},
	);
}

const anonymous = async () =>
	(await names()).filter((n) => /^[a-f0-9]{64}$/.test(n));

describe("remove volumes", () => {
	test("removes what the app made: a named volume and an unnamed one", async () => {
		await app(
			`services:\n  web:\n${image}    volumes:\n      - data:/data\n      - /cache\nvolumes:\n  data:\n`,
		);
		expect(await names()).toContain("web_data");
		expect(await anonymous()).toHaveLength(1);
		expect(await deleted()).toBe("");
		expect(await names()).not.toContain("web_data");
		expect(await anonymous()).toEqual([]);
	});

	test("after a second deploy too: the volume is still the one the app made", async () => {
		await app(DATA);
		expect(await ended(await deploy())).toMatchObject({ state: "succeeded" });
		await waitFor(async () => !t.h.service.busyByName().has("web"), "idle");
		expect(await deleted()).toBe("");
		expect(await names()).not.toContain("web_data");
	});

	test.each([
		["declares no volume", NONE],
		["declares a volume of the same name", DATA],
	])(
		"keeps the volume of an earlier app of this name, when the new one %s",
		async (_what, compose) => {
			await app(DATA);
			await deleted(false);
			await app(compose);
			const said = await deleted();
			expect(await names()).toContain("web_data");
			expect(said).toContain("web_data (");
		},
	);

	test.each([
		["declares no volume", NONE],
		["declares a volume of the same name", DATA],
	])(
		"keeps the volume of a project run by hand, when the app %s",
		async (_what, compose) => {
			await byHand("web_data", "web");
			await app(compose);
			const said = await deleted();
			expect(await names()).toContain("web_data");
			expect(said).toContain("web_data (");
		},
	);

	test("keeps a volume that was made again after the app made it", async () => {
		await app(DATA);
		const { jobId } = await t.h.service.action({
			name: "web" as never,
			action: "down",
			opId: opId(),
		});
		await ended(jobId);
		await waitFor(async () => !t.h.service.busyByName().has("web"), "idle");
		await docker().removeVolume("web_data");
		await new Promise((resolve) => setTimeout(resolve, 5));
		await byHand("web_data", "web");
		const said = await deleted();
		expect(await names()).toContain("web_data");
		expect(said).toContain("web_data (it was made again");
	});

	test("keeps a volume that another container uses, and finishes the delete", async () => {
		await app(
			`services:\n  web:\n${image}    volumes:\n      - data:/data\n      - logs:/logs\nvolumes:\n  data:\n  logs:\n`,
		);
		await handProject(
			"other",
			`services:\n  reader:\n${image}    volumes:\n      - d:/data\nvolumes:\n  d:\n    name: web_data\n    external: true\n`,
		);
		const said = await deleted();
		expect(await names()).toContain("web_data");
		expect(await names()).not.toContain("web_logs");
		expect(said).toContain("web_data (the container other-reader-1 uses it)");
	});

	test("keeps a volume that another app on the box names too, also when that app is down", async () => {
		await app(named("    name: media\n"));
		await app(
			`services:\n  web:\n${image}    volumes:\n      - m:/media\nvolumes:\n  m:\n    name: media\n`,
			"blog",
		);
		const { jobId } = await t.h.service.action({
			name: "blog" as never,
			action: "down",
			opId: opId(),
		});
		await ended(jobId);
		const said = await deleted();
		expect(await names()).toContain("media");
		expect(said).toContain("media (another app on this computer names it too)");
	});

	test("keeps a volume the compose file no longer names, as on this server", async () => {
		await app(DATA);
		const { sha256 } = await t.h.service.composeGet("web");
		await t.h.service.composeSave({
			name: "web" as never,
			text: NONE,
			baseSha256: sha256 as string,
		} as never);
		expect(await ended(await deploy())).toMatchObject({ state: "succeeded" });
		await waitFor(async () => !t.h.service.busyByName().has("web"), "idle");
		const said = await deleted();
		expect(await names()).toContain("web_data");
		expect(said).toContain("web_data (the compose file no longer names it)");
	});

	test.each(["down", "remove:volumes"] as const)(
		"cut off at %s and asked again: the unnamed volume goes too, the kept one stays",
		async (step) => {
			await byHand("web_media", "web");
			await app(
				`services:\n  web:\n${image}    volumes:\n      - data:/data\n      - /cache\n      - m:/media\nvolumes:\n  data:\n  m:\n    name: web_media\n`,
			);
			expect(await anonymous()).toHaveLength(1);
			const hold = t.stacks.holdAt(step);
			const jobId = await remove();
			await hold.reached;
			t.stacks.powerLoss();
			expect((await ended(jobId))?.state).toBe("interrupted");
			const said = await deleted();
			expect(await names()).not.toContain("web_data");
			expect(await anonymous()).toEqual([]);
			expect(await names()).toContain("web_media");
			expect(said).toContain("web_media (");
		},
	);

	test("a first deploy cut off with its containers there: the volume it made goes", async () => {
		await t.h.service.create(boxInput("web", { compose: DATA }));
		const hold = t.stacks.holdAt("after-up");
		const jobId = await deploy();
		await hold.reached;
		t.stacks.powerLoss();
		expect((await ended(jobId))?.state).toBe("interrupted");
		await waitFor(async () => !t.h.service.busyByName().has("web"), "idle");
		expect(await deleted()).toBe("");
		expect(await names()).not.toContain("web_data");
	});

	test("unnamed volumes of an app stay without the tick", async () => {
		await app(ANON);
		await deleted(false);
		expect(await anonymous()).toHaveLength(1);
	});
});

// A box refuses an app with an external volume today; the removal does not lean on that.
describe("removing the volumes of a model that calls one external", () => {
	test("leaves it, also when neod's record says the app made it", async () => {
		await byHand("web_media", "web");
		const volume = (await docker().volumes()).find(
			(v) => v.name === "web_media",
		);
		const stack = { id: "abcdef123456", name: "web" };
		const layout = stackLayout(t.stacks.deps.roots, {
			...stack,
			source: { kind: "inline" },
		});
		mkdirSync(layout.neoDir, { recursive: true });
		writeFileSync(
			join(layout.neoDir, "volumes.json"),
			JSON.stringify({ web_media: { createdAt: volume?.createdAt } }),
		);
		writeFileSync(
			layout.frozen,
			JSON.stringify({
				name: "web",
				services: { web: { image: "traefik/whoami:latest" } },
				volumes: { m: { name: "web_media", external: true } },
			}),
		);
		const said = await removeOwnVolumes({
			docker: docker(),
			layout,
			state: t.stacks.deps.roots.state,
			stack,
			kept: [
				{
					name: "web",
					directory: layout.neoDir,
					files: [layout.frozen],
					envFiles: [],
				},
			],
			log: () => {},
		});
		expect(said).toBe(
			"Volumes that stayed: web_media (the compose file calls it external)",
		);
		expect(await names()).toContain("web_media");
	});
});
