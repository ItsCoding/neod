import { stackDataId } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Context } from "../../context.js";
import { DockerServices } from "../../docker/services.js";
import { appRouter } from "../../routers/index.js";
import { APP, type DataRig, dataRig, fill } from "../../stacks/data/rig.js";
import { StackData } from "../../stacks/data/service.js";
import {
	createRegistry,
	registerToolModules,
	type ToolCtx,
} from "../registry.js";
import { createDockerTools } from "./docker.js";

// `stack_data_move`, and the place of `stack_create`, through the real routers and the real job. The data disks are "Films" (disk1) and
// "Games" (disk2).

let rig: DataRig;
let data: StackData;
let docker: DockerServices;
beforeEach(async () => {
	rig = await dataRig();
	fill(rig, { [`${APP}_data`]: "rows" });
	data = new StackData({
		moves: rig.moves,
		sizes: async () => ({}),
		system: async () => null,
	});
	rig.h.service.dataPlaces = {
		check: (place) => data.check(place),
		set: (id, place) => data.store.setPlace(id, place),
		of: (id) => data.store.place(id),
	};
	docker = new DockerServices({
		db: rig.h.db,
		docker: rig.docker,
		jobs: rig.h.jobs,
		secrets: rig.h.secrets,
		clock: () => rig.h.now.value,
		proxySubnet: "172.30.0.0/16",
		redeploy: async () => {},
		dataOf: (name) => data.volumeOf(name),
	});
});
afterEach(async () => {
	docker.stop();
	await rig.dispose();
});

const caller = () =>
	appRouter.createCaller({
		session: { id: "s1", ownerId: "owner" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: {
			stacks: rig.h.service,
			jobs: rig.h.jobs,
			stackData: data,
			dockerServices: docker,
		},
		deps: {
			db: rig.h.db,
			clock: () => rig.h.now.value,
			config: { features: [] },
			auth: { isActive: () => true },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	} as unknown as Context);

function registry() {
	const made = createRegistry();
	registerToolModules(made, {}, [
		createDockerTools({ pollMs: 5, deployWaitMs: 20_000, pullWaitMs: 20_000 }),
	]);
	return made;
}
async function run(name: string, input: unknown) {
	const def = registry().tool(name);
	if (!def) throw new Error(`no tool ${name}`);
	return def.execute(def.input.parse(input), {
		chatId: "chat-1",
		runId: "run-1",
		signal: new AbortController().signal,
		caller: caller(),
		audit: () => {},
		access: () => undefined,
		machines: {
			granted: () => false,
			created: () => {},
			active: () => undefined,
			setActive: () => {},
		},
		ownerControls: () => false,
		emit: () => {},
	} as unknown as ToolCtx);
}
const audits = () =>
	(
		rig.h.db.$client
			.prepare(
				"select action, target from audit where action like 'stack.data%'",
			)
			.all() as { action: string; target: string }[]
	).map((a) => `${a.action} ${a.target}`);

describe("stack_data_move", () => {
	test("asks the owner first, moves by the disk's name, and leaves a row in Activity with from and to", async () => {
		expect(registry().tool("stack_data_move")?.risk).toBe("control");
		const out = await run("stack_data_move", { name: APP, to: "Films" });
		expect(out.text).toContain("succeeded");
		expect(out.text).toContain("old copy is kept until the owner deletes it");
		expect(await rig.contentOf("db", "/var/lib/postgresql/data")).toBe("rows");
		expect(audits()).toEqual([
			`stack.data.move ${APP} from System disk to Films`,
		]);
	});

	test("an unknown disk is answered with the places there are; a disk that is away with its name", async () => {
		await expect(
			run("stack_data_move", { name: APP, to: "Music" }),
		).rejects.toThrow("disk1 (Films");
		rig.disks.disk1.state = "missing";
		await expect(
			run("stack_data_move", { name: APP, to: "Films" }),
		).rejects.toThrow("not connected");
		expect(audits()).toEqual([]);
	});

	test("takes no path, and no tool deletes an old copy", async () => {
		await expect(
			run("stack_data_move", { name: APP, to: "/srv/disks/disk1" }),
		).rejects.toThrow("There is no place");
		const names = registry()
			.tools()
			.map((t) => t.name);
		expect(names.filter((n) => /cop(y|ies)|data/.test(n))).toEqual([
			"stack_data_move",
		]);
	});
});

test("no clean-up takes an old copy, nor the data in use", async () => {
	await run("stack_data_move", { name: APP, to: "Films" });
	const volumes = async () =>
		(await rig.docker.volumes())
			.map((v) => v.name)
			.filter((name) => name.startsWith(APP));
	const names = await volumes();
	expect(names).toContain(`${APP}_data`);
	await run("volume_prune", {});
	await run("volume_prune", { names });
	for (const name of names)
		await expect(run("volume_delete", { name })).rejects.toThrow(
			/of the app shop/,
		);
	expect(await volumes()).toEqual(names);
});

test("stack_create puts the data of the new app on the disk it names", async () => {
	const compose =
		"services:\n  web:\n    image: busybox:1.36\n    volumes:\n      - d:/d\nvolumes:\n  d: {}\n";
	await run("stack_create", {
		name: "notes",
		source: { kind: "inline", compose },
		place: "Games",
	});
	const row = rig.h.service.store.byName("notes");
	expect(data.store.place(row?.id ?? "")).toBe("disk2");
	expect(stackDataId("volume", "d")).toMatch(/^vol-d-/);
	await expect(
		run("stack_create", {
			name: "more",
			source: { kind: "inline", compose },
			place: "Music",
		}),
	).rejects.toThrow("There is no place");
	expect(rig.h.service.store.byName("more")).toBeNull();
});
