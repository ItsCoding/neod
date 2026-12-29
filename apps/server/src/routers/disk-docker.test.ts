import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, expect, test } from "vitest";
import { appOfProcedure, kindOfProcedure } from "../access/map.js";
import type { Context } from "../context.js";
import { audit } from "../db/schema.js";
import { JOB, type Rig, storeRig } from "../disk/docker-store/rig.js";
import type { DockerStore } from "../disk/docker-store/service.js";
import { appRouter } from "./index.js";

// disk.docker.*: the panel only, and every change is on record.

let rig: Rig;
beforeEach(() => {
	rig = storeRig();
});
afterEach(() => rig.close());

const caller = (
	dockerStore: DockerStore | undefined,
	over: Record<string, unknown> = {},
) =>
	appRouter.createCaller({
		session: { id: "s1", ownerId: "owner-1" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: { disk: { dockerStore } },
		deps: {
			db: rig.db,
			clock: () => 1,
			auth: { isActive: () => true },
			config: { features: [] },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
		...over,
	} as unknown as Context).disk.docker;
const audits = () =>
	rig.db
		.select()
		.from(audit)
		.all()
		.map((a) => [a.action, a.target]);

test("no visitor, no API token and no Assistant, and only who may change the settings", async () => {
	const calls = (c: ReturnType<typeof caller>) => [
		() => c.get(),
		() => c.move({ to: "disk1", stopApps: true }),
		() => c.useSystem(),
		() => c.removeCopy({ place: "system" }),
	];
	for (const [over, code] of [
		[{ session: null }, "UNAUTHORIZED"],
		[{ apiToken: { id: "t1" } }, "FORBIDDEN"],
		[{ assistant: { chatId: "c1" } }, "FORBIDDEN"],
	] as const)
		for (const call of calls(caller(rig.neod(), over)))
			await expect(call()).rejects.toMatchObject({ code });
	expect(rig.host.calls).toEqual([]);
	for (const name of ["get", "move", "useSystem", "removeCopy"])
		expect(appOfProcedure(`disk.docker.${name}`)).toBe("settings");
	expect(kindOfProcedure("disk.docker.get", "query")).toBe("view");
	expect(kindOfProcedure("disk.docker.useSystem", "mutation")).toBe("change");
});

test("a place is all that can be sent, and every app stopping has to be said", async () => {
	const c = caller(rig.neod());
	for (const input of [
		{ to: "/srv/disks/disk1", stopApps: true },
		{ to: "../disk1", stopApps: true },
		{ to: "disk1", stopApps: false },
		{ to: "disk1", stopApps: true, path: "/" },
	])
		await expect(c.move(input as never)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
	expect(rig.host.calls).toEqual([]);
});

test("a move is a job, and what is refused is on record too", async () => {
	const store = rig.neod();
	const c = caller(store);
	expect(await c.get()).toMatchObject({ place: "system", refused: null });
	await expect(c.move({ to: "system", stopApps: true })).rejects.toBeInstanceOf(
		Error,
	);
	expect(await c.move({ to: "disk1", stopApps: true })).toEqual({
		jobId: JOB,
	});
	rig.jobs.active.length = 0;
	rig.host.stores.set("disk1", { whole: true, containers: [], images: [] });
	await c.removeCopy({ place: "disk1" });
	expect(audits()).toEqual([
		["disk.docker.move.refused", "system"],
		["disk.docker.move", "disk1"],
		["disk.docker.removeCopy", "disk1"],
	]);
});

test("without Docker there is nothing to show, and nothing to call", async () => {
	const c = caller(undefined);
	expect(await c.get()).toBe(null);
	await expect(c.move({ to: "disk1", stopApps: true })).rejects.toMatchObject({
		cause: expect.any(NeoError),
	});
});
