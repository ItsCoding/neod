// The few numbers a live card shows: only what the part's own list already says, nothing that is measured for it.
import { describe, expect, it } from "vitest";
import type { AppServices } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { createThings } from "./things.js";
import { thingParts } from "./things-sources.js";

const MIB = 1024 * 1024;

function feed(services: unknown) {
	const db = openDb(":memory:");
	runMigrations(db);
	return createThings({
		parts: thingParts(services as AppServices, { db, host: {} as never }),
		clock: () => 0,
	});
}

const machine = (more: object) => ({
	id: "m1",
	name: "build-vm",
	state: "running",
	offline: false,
	cpuPercent: 12.4,
	memoryUsedMiB: 3174,
	memoryMiB: 8192,
	startedAt: 5,
	...more,
});

describe("what a live card can show", () => {
	const facts = async (services: unknown, kind: string, id: string) =>
		(await feed(services).status([{ kind: kind as never, id }], new Set()))[0]
			?.facts;

	it("has a running machine's processor, memory and start", async () => {
		const services = {
			machines: { loaded: true, list: () => [machine({})] },
		};
		expect(await facts(services, "machine", "m1")).toEqual([
			{ label: "Processor", value: "12 %" },
			{ label: "Memory", value: "3.1 of 8 GB" },
			{ label: "Running since", at: 5 },
		]);
	});

	it("has only the size of a machine that is stopped or away", async () => {
		for (const more of [{ state: "stopped" }, { offline: true }]) {
			const services = {
				machines: { loaded: true, list: () => [machine(more)] },
			};
			expect(await facts(services, "machine", "m1")).toEqual([
				{ label: "Memory", value: "8 GB" },
			]);
		}
	});

	it("has a backup's newest and next run", async () => {
		const services = {
			backupItems: {
				list: () => [
					{
						id: "b1",
						name: "Photos nightly",
						state: "protected",
						running: false,
						newest: { at: 7, bytes: 2 * 1024 * MIB },
						nextRunAt: 9,
					},
				],
			},
		};
		expect(await facts(services, "backup", "b1")).toEqual([
			{ label: "Last good", at: 7 },
			{ label: "Size", value: "2 GB" },
			{ label: "Next", at: 9 },
		]);
	});
});
