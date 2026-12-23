import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { SecretStore } from "../secrets/store.js";
import { makeBoxKeys, saveBoxKeys } from "./keys.js";
import { BoxService } from "./service.js";
import { BoxStore } from "./store.js";
import type { UpdateSource } from "./updater.js";
import {
	MACHINE_ID,
	makeSource,
	RELEASE_NEW,
	RELEASE_OLD,
	UpdateBox,
} from "./updater-rig.js";

// The box service with its updater, against a real agent: what the lists, the refusals and the attention say while a box is moved to
// the release of this server (updater.test.ts has the steps themselves).

const ID = "box-0000000a";
const HOST_KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOZ3jrOxVDTkqVNn2Zy5pcTrmWDtq1mDkXxlpX8kQ1Dp";

let dir = "";
const cleanup: Array<() => void | Promise<void>> = [];
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-box-service-update-"));
});
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
	rmSync(dir, { recursive: true, force: true });
});

async function until(
	what: string,
	test: () => boolean,
	ms = 4000,
): Promise<void> {
	const end = Date.now() + ms;
	while (!test()) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 5));
	}
}

function rig(o: { withUpdater?: boolean; waitMs?: number } = {}): {
	service: BoxService;
	box: UpdateBox;
	source: { value: UpdateSource | null };
} {
	const db = openDb(":memory:");
	cleanup.push(() => {
		db.$client.close();
	});
	runMigrations(db);
	const store = new BoxStore(db);
	const secrets = new SecretStore(db, Buffer.alloc(32, 3));
	const box = new UpdateBox();
	cleanup.push(() => box.dispose());
	saveBoxKeys(secrets, ID, makeBoxKeys());
	store.insert({
		id: ID,
		name: "box-2",
		color: "teal",
		address: "192.168.1.20",
		port: 22,
		hostKey: HOST_KEY,
		machineId: MACHINE_ID,
		mac: null,
		release: RELEASE_OLD,
		terminalEnabled: true,
		createdAt: 1,
		lastSeenAt: null,
	});
	const source = { value: makeSource(dir, RELEASE_NEW) as UpdateSource | null };
	const service = new BoxService({
		store,
		secrets,
		clock: () => 10_000_000,
		release: RELEASE_NEW,
		tmpDir: dir,
		local: () => ({ name: "neo-host", address: "192.168.1.10" }),
		transportFor: () => box.transport(),
		timing: {
			reconnectMs: [10],
			pingIntervalMs: 10_000,
			helloTimeoutMs: 2000,
		},
		admitTimeoutMs: 1500,
		update:
			o.withUpdater === false
				? undefined
				: {
						source: async () => source.value,
						waitMs: o.waitMs ?? 3000,
						pollMs: 10,
					},
		adoption: {
			panelBase: () => null,
			panelAddresses: async () => [],
			release: async () => null,
			self: () => ({ machineId: null, addresses: [] }),
		},
	});
	cleanup.push(() => service.stop());
	return { service, box, source };
}

const view = (service: BoxService) => service.list().find((b) => b.id === ID);

describe("a box on another release", () => {
	test("is updated by itself, shows the step in the list, and is online on the release of this server afterwards", async () => {
		const { service, box } = rig();
		await service.start();
		await until(
			"an update step in the list",
			() => view(service)?.update !== undefined,
		);
		expect(view(service)).toMatchObject({
			link: "mismatch",
			update: { step: expect.stringMatching(/sending|installing|waiting/) },
		});
		await until(
			"the box to be online on the new release",
			() =>
				view(service)?.link === "online" &&
				view(service)?.release === RELEASE_NEW,
		);
		expect(view(service)?.update).toBeUndefined();
		expect(box.release).toBe(RELEASE_NEW);
		expect(service.attention()).toEqual([]);
	});

	test("while it is updated, an action is refused with '<name> is being updated', and attention says nothing about it being away", async () => {
		const { service, box } = rig({ waitMs: 30_000 });
		box.end = "never-returns";
		await service.start();
		await until("waiting", () => view(service)?.update?.step === "waiting");
		await expect(service.reboot(ID)).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "box-2 is being updated",
		});
		await expect(service.shutdown(ID)).rejects.toThrow(
			"box-2 is being updated",
		);
		// the lists stay readable
		expect(view(service)).toMatchObject({
			name: "box-2",
			link: "mismatch",
			release: RELEASE_OLD,
		});
		expect(service.attention()).toEqual([]);
		expect(box.helperCalls.map((c) => c.op)).not.toContain("system.reboot");
	});

	test("after a failed update the owner sees it, the refusal says so, and Try again moves the box", async () => {
		const { service, box, source } = rig();
		const good = source.value as UpdateSource;
		source.value = { ...good, sha256: "1".repeat(64) };
		await service.start();
		await until("the failure", () => view(service)?.update?.step === "failed");
		expect(view(service)?.update?.message).toBe(
			"box-2: The release did not arrive intact",
		);
		expect(service.attention()).toEqual([
			expect.objectContaining({
				id: `box-update:${ID}`,
				level: "error",
				title: "box-2 could not be updated",
				href: "/settings/boxes",
			}),
		]);
		await expect(service.reboot(ID)).rejects.toThrow(
			"box-2 runs another release of neod and could not be updated",
		);
		// Try again, with a good copy
		source.value = good;
		service.retryUpdate(ID);
		await until(
			"the box to be online on the new release",
			() =>
				view(service)?.link === "online" &&
				view(service)?.release === RELEASE_NEW,
		);
		expect(service.attention()).toEqual([]);
		expect(box.release).toBe(RELEASE_NEW);
	});

	test("Try again needs a box that exists and an updater", async () => {
		const { service } = rig();
		expect(() => service.retryUpdate("box-0000ffff")).toThrow(
			"There is no such box",
		);
		const without = rig({ withUpdater: false });
		expect(() => without.service.retryUpdate(ID)).toThrow(
			"Updates of boxes are not available",
		);
	});

	test("without an updater a box on another release only shows as mismatch and nothing is sent", async () => {
		const { service, box } = rig({ withUpdater: false });
		await service.start();
		await until("mismatch", () => view(service)?.link === "mismatch");
		await new Promise((r) => setTimeout(r, 60));
		expect(box.helperCalls).toEqual([]);
		expect(view(service)?.update).toBeUndefined();
		await expect(service.reboot(ID)).rejects.toThrow("box-2 is being updated");
	});

	test("a box that is removed while it is updated stops being updated", async () => {
		const { service, box } = rig({ waitMs: 30_000 });
		box.end = "never-returns";
		await service.start();
		await until("waiting", () => view(service)?.update?.step === "waiting");
		await service.remove(ID, { forget: true });
		expect(service.list().map((b) => b.id)).toEqual(["local"]);
		expect(service.attention()).toEqual([]);
	});
});
