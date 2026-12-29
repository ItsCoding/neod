import { createMockDocker } from "@neo/host";
import { NeoError } from "@neo/shared";
import { expect, test } from "vitest";
import { dockerHoldGuard, holdDriver, needsDocker } from "./hold.js";
import { systemRoomOf } from "./wiring.js";

// While Docker's images are moved, or their disk is away: one reason for everything that needs Docker.

const WHY = "The disk Media is not connected";

test("a job that needs Docker waits with the reason, so a schedule tries later; every other job starts", () => {
	const guard = dockerHoldGuard(() => WHY);
	for (const kind of [
		"stack.deploy",
		"volume.backup",
		"image.build",
		"neo.backup",
		"takeout.close",
		"takeout.move",
	] as const)
		expect(guard(kind)).toBe(`busy: ${WHY}`);
	for (const kind of [
		"disk.scan",
		"disk.attach",
		"docker.images-move",
	] as const)
		expect(guard(kind)).toBe(null);
	// the stack of another box runs on that box's Docker
	expect(guard("stack.deploy", ["box-2" as never])).toBe(null);
	expect(dockerHoldGuard(() => null)("stack.deploy")).toBe(null);
	expect(needsDocker("nothing")).toBe(false);
});

test("a call that needs Docker says the reason, the lists do not, and the mover gets past it", async () => {
	const docker = createMockDocker();
	let held: string | null = WHY;
	const free = holdDriver(docker, () => held);
	const id = (await docker.containers({ all: true }))[0]?.id ?? "";
	for (const call of [
		() => docker.containerAction(id, "stop"),
		() => docker.runOnce({} as never),
		async () => docker.runOnceStream({} as never),
		async () => docker.readVolume({} as never),
	])
		await expect(call()).rejects.toEqual(new NeoError("UNAVAILABLE", WHY));
	await free.containerAction(id, "stop");
	held = null;
	await docker.containerAction(id, "start");
	// a second app on the same driver takes over, and does not wrap it twice
	const action = docker.containerAction;
	expect(holdDriver(docker, () => "second")).toBe(free);
	expect(docker.containerAction).toBe(action);
	await expect(docker.containerAction(id, "stop")).rejects.toThrow("second");
});

test("the room of the system disk is the one of /var/lib: of the encrypted state where there is one", () => {
	const fs = (mount: string, sizeBytes: number) =>
		({ mount, sizeBytes, freeBytes: 1, kind: "local" }) as never;
	expect(systemRoomOf([fs("/", 10), fs("/srv/disks/disk1", 99)])).toEqual({
		total: 10,
		free: 1,
	});
	expect(systemRoomOf([fs("/", 10), fs("/var", 20)])?.total).toBe(20);
	expect(systemRoomOf([fs("/", 10), fs("/srv/neo-state", 30)])?.total).toBe(30);
	expect(systemRoomOf([])).toBe(null);
});
