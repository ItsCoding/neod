import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MockDocker } from "@neo/host";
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

	/** An unnamed volume that a container made by hand left on the box. */
	async function leftUnnamed(): Promise<string> {
		await handProject(
			"other",
			`services:\n  old:\n${image}    volumes:\n      - /cache\n`,
		);
		const [name] = await anonymous();
		return name as string;
	}
	const oldContainer = async () =>
		(await docker().containers({ all: true })).find(
			(c) => c.name === "other-old-1",
		)?.id as string;

	test("keeps an unnamed volume the compose file takes by its name", async () => {
		const taken = await leftUnnamed();
		await docker().containerAction(await oldContainer(), "remove");
		await app(named(`    name: ${taken}\n`));
		await deleted();
		expect(await names()).toContain(taken);
	});

	test("keeps it too when a later revision no longer names it", async () => {
		const taken = await leftUnnamed();
		await docker().containerAction(await oldContainer(), "remove");
		await app(named(`    name: ${taken}\n`));
		// the container still has it: the record is all that says whose it is
		const { sha256 } = await t.h.service.composeGet("web");
		await t.h.service.composeSave({
			name: "web" as never,
			text: NONE,
			baseSha256: sha256 as string,
		} as never);
		for (const file of ["frozen.json", "frozen.next.json"])
			writeFileSync(
				join(
					t.stacks.deps.roots.state,
					t.h.service.store.byName("web")?.id as string,
					file,
				),
				"{",
			);
		await deleted();
		expect(await names()).toContain(taken);
	});

	test("keeps the unnamed volumes it took from another container with volumes_from", async () => {
		const taken = await leftUnnamed();
		await t.h.service.create(
			boxInput("web", {
				compose: `services:\n  web:\n${image}    volumes_from:\n      - container:other-old-1\n`,
			}),
		);
		const { jobId } = await t.h.service.deploy({
			name: "web" as never,
			opId: opId(),
			acknowledge: ["shares_namespace"],
		});
		expect(await ended(jobId)).toMatchObject({ state: "succeeded" });
		await waitFor(async () => !t.h.service.busyByName().has("web"), "idle");
		await docker().containerAction(await oldContainer(), "remove");
		await deleted();
		expect(await names()).toContain(taken);
	});

	test("removes the unnamed volume the app made, also after down took its container", async () => {
		await app(ANON);
		const { jobId } = await t.h.service.action({
			name: "web" as never,
			action: "down",
			opId: opId(),
		});
		await ended(jobId);
		await waitFor(async () => !t.h.service.busyByName().has("web"), "idle");
		expect(await anonymous()).toHaveLength(1);
		await deleted();
		expect(await anonymous()).toEqual([]);
	});

	test("unnamed volumes of an app stay without the tick", async () => {
		await app(ANON);
		await deleted(false);
		expect(await anonymous()).toHaveLength(1);
	});
});

// The record of one volume over its life: a volume is the app's only when it is certain that an `up` of the app made it.
describe("what counts as made by the app", () => {
	const NO_RECORD = "web_data (neod has no record that this app made it)";
	const CUT = "web_data (a deploy that was cut off may have made it)";
	/** Compose makes the volumes before any container: with its folder away, `up` fails after it made the volume. */
	const mounts = (...list: string[]) =>
		`services:\n  web:\n${image}    volumes:\n${list.map((m) => `      - ${m}\n`).join("")}volumes:\n  data:\n`;
	const FAILS_AFTER = mounts("data:/data", "./cfg:/cfg");

	const folderAway = (away: boolean) =>
		(docker() as MockDocker).setNasDown(
			join(t.stacks.deps.roots.projects, "web", "cfg"),
			away,
		);
	/** `up` fails before it makes anything, as when the network cannot be made. */
	const upFails = (() => {
		let real: MockDocker["compose"]["up"] | null = null;
		return (fails: boolean) => {
			const { compose } = docker();
			if (fails) {
				real = compose.up;
				compose.up = async () => {
					throw new Error("failed to create network web_default");
				};
			} else if (real) compose.up = real;
		};
	})();
	const idle = () =>
		waitFor(async () => !t.h.service.busyByName().has("web"), "idle");
	async function redeploy(state = "succeeded") {
		expect(await ended(await deploy())).toMatchObject({ state });
		await idle();
	}
	async function act(action: "up" | "down", service?: string) {
		const { jobId } = await t.h.service.action({
			name: "web" as never,
			action,
			...(service ? { service } : {}),
			opId: opId(),
		});
		expect(await ended(jobId)).toMatchObject({ state: "succeeded" });
		await idle();
	}
	async function save(compose: string) {
		const { sha256 } = await t.h.service.composeGet("web");
		await t.h.service.composeSave({
			name: "web" as never,
			text: compose,
			baseSha256: sha256 as string,
		} as never);
	}
	/** The deploy is cut where `step` is. */
	async function cutDeploy(step: "up" | "after-up") {
		await t.h.service.create(boxInput("web", { compose: DATA }));
		const hold = t.stacks.holdAt(step);
		const jobId = await deploy();
		await hold.reached;
		t.stacks.powerLoss();
		expect((await ended(jobId))?.state).toBe("interrupted");
		await idle();
	}
	async function failedDeploy(compose: string, broken: (now: boolean) => void) {
		broken(true);
		await t.h.service.create(boxInput("web", { compose }));
		await redeploy("failed");
		broken(false);
	}
	async function stays(reason: string) {
		const said = await deleted();
		expect(await names()).toContain("web_data");
		expect(said).toContain(reason);
	}
	async function goes() {
		expect(await deleted()).toBe("");
		expect(await names()).not.toContain("web_data");
	}

	test.each([
		["deployed again", true],
		["not deployed again", false],
	])(
		"a deploy that failed before the volume, one made by hand, %s: it stays",
		async (_what, again) => {
			await failedDeploy(DATA, upFails);
			expect(await names()).not.toContain("web_data");
			await byHand("web_data", "web");
			if (again) await redeploy();
			await stays(NO_RECORD);
		},
	);

	test("the same for a volume a later revision adds", async () => {
		await app(NONE);
		await save(DATA);
		upFails(true);
		await redeploy("failed");
		upFails(false);
		await byHand("web_data", "web");
		await redeploy();
		await stays(NO_RECORD);
	});

	test("removed by hand, not made again by a failed deploy, then made by hand: it stays", async () => {
		await app(DATA);
		await act("down");
		await docker().removeVolume("web_data");
		upFails(true);
		await redeploy("failed");
		upFails(false);
		await byHand("web_data", "web");
		await redeploy();
		await stays(NO_RECORD);
	});

	test("an up of another service does not make a later volume of the name the app's", async () => {
		await app(
			`services:\n  web:\n${image}  db:\n${image}    volumes:\n      - data:/data\nvolumes:\n  data:\n`,
		);
		await act("down");
		await docker().removeVolume("web_data");
		await act("up", "web");
		await byHand("web_data", "web");
		await act("up");
		await stays(NO_RECORD);
	});

	test.each([
		["deployed again", true],
		["not deployed again", false],
	])(
		"a deploy that failed after the volume, %s: it goes",
		async (_what, again) => {
			await failedDeploy(FAILS_AFTER, folderAway);
			expect(await names()).toContain("web_data");
			if (again) await redeploy();
			await goes();
		},
	);

	// cut before the volume or between it and the containers: neod cannot tell the two apart
	test.each([
		["not deployed again", false, CUT],
		["deployed again", true, NO_RECORD],
	])(
		"cut before any container had the volume, %s: it stays",
		async (_what, again, reason) => {
			await cutDeploy("up");
			await byHand("web_data", "web");
			if (again) await redeploy();
			await stays(reason);
		},
	);

	test("cut with the containers there and deployed again: it goes", async () => {
		await cutDeploy("after-up");
		await redeploy();
		await goes();
	});

	test("made by hand while the up runs: it stays", async () => {
		await t.h.service.create(boxInput("web", { compose: DATA }));
		const hold = t.stacks.holdAt("up");
		const jobId = await deploy();
		await hold.reached;
		await byHand("web_data");
		hold.release();
		expect(await ended(jobId)).toMatchObject({ state: "succeeded" });
		await idle();
		await stays(NO_RECORD);
	});

	test("removed by hand and made again by the app's next deploy: it goes", async () => {
		await app(DATA);
		await act("down");
		await docker().removeVolume("web_data");
		await redeploy();
		await goes();
	});

	test("renamed in the compose file: the new one goes, the old one stays", async () => {
		await app(DATA);
		await save(
			`services:\n  web:\n${image}    volumes:\n      - store:/data\nvolumes:\n  store:\n`,
		);
		await redeploy();
		await stays("web_data (the compose file no longer names it)");
		expect(await names()).not.toContain("web_store");
	});

	test("a delete cut after the volumes, one made by hand, then asked again: it stays", async () => {
		await app(DATA);
		const hold = t.stacks.holdAt("remove:folder");
		const jobId = await remove();
		await hold.reached;
		t.stacks.powerLoss();
		expect((await ended(jobId))?.state).toBe("interrupted");
		expect(await names()).not.toContain("web_data");
		await new Promise((resolve) => setTimeout(resolve, 5));
		await byHand("web_data", "web");
		await stays("web_data (it was made again since this app made it)");
	});

	/** A file of the app's state folder on the box. */
	const stateFile = (file: string) =>
		join(
			t.stacks.deps.roots.state,
			t.h.service.store.byName("web")?.id as string,
			file,
		);

	test.each([
		["damaged", (file: string) => writeFileSync(file, "{")],
		["missing", (file: string) => rmSync(file)],
	])(
		"with a %s record it stays, also after another deploy",
		async (_what, break_) => {
			await app(DATA);
			break_(stateFile("volumes.json"));
			await redeploy();
			await stays(NO_RECORD);
		},
	);

	test("with no readable compose file kept it stays, and the job says that", async () => {
		await app(DATA);
		for (const file of ["frozen.json", "frozen.next.json"])
			if (existsSync(stateFile(file))) writeFileSync(stateFile(file), "{");
		await stays("web_data (neod cannot read its copy of the compose file)");
	});

	test("a Compose that cannot read the project at the delete changes nothing", async () => {
		await app(DATA);
		docker().compose.config = async () => {
			throw new Error("Docker is busy");
		};
		await goes();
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
			log: () => {},
		});
		expect(said).toBe(
			"Volumes that stayed: web_media (the compose file calls it external)",
		);
		expect(await names()).toContain("web_media");
	});
});
