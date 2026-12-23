import { createMockVm } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { MachineEventLog } from "./event-log.js";
import { permissiveGuard } from "./guard.js";
import { MachineService } from "./service.js";

// The history of a machine stays with its UUID while a move has taken it out of every box for a moment (review I-4): neither the Logs
// lines nor the start time may go because the machine is, for a moment, defined nowhere.

let db: Db;
let mock: ReturnType<typeof createMockVm>;
let machines: MachineService;
let log: MachineEventLog;

beforeEach(async () => {
	db = openDb(":memory:");
	runMigrations(db);
	mock = createMockVm({ clock: Date.now });
	log = new MachineEventLog(db, () => 1);
	machines = new MachineService({
		driver: mock,
		db,
		clock: () => 1,
		guard: permissiveGuard,
		pollMs: 3_600_000,
		log,
	});
	await machines.start();
});
afterEach(() => {
	machines.stop();
	db.$client.close();
});

async function oneMachine() {
	const first = (await mock.list())[0];
	if (!first) throw new Error("the mock has no machine");
	return first;
}

const row = (m: { id: string; name: string }, state: "moving" | "kept") => {
	machines.originals.begin({
		uuid: m.id,
		name: m.name,
		fromBox: "local",
		toBox: "box-00000002",
		volumes: [],
		bytes: 0,
		jobId: null,
		startAfter: false,
		autostart: false,
	});
	machines.originals.update(m.id, { state });
};

describe("a machine that is on no box for a moment", () => {
	test("keeps its Logs lines while its move is under way", async () => {
		const m = await oneMachine();
		await machines.refresh();
		log.add(m.id, "info", "neo", "a line from before the move");
		row(m, "moving");
		// the retire: no box defines the machine; the panel reads the list again
		await mock.power(m.name, "forceOff").catch(() => undefined);
		await mock.deleteMachine(m.name, { deleteDisks: false });
		await machines.refresh();
		await machines.refresh(m.name);
		expect(log.list(m.id, 10).map((l) => l.message)).toContain(
			"a line from before the move",
		);
	});

	test("a machine that was deleted with no move (or whose move is done and kept) loses its lines as before", async () => {
		const m = await oneMachine();
		await machines.refresh();
		log.add(m.id, "info", "neo", "a line");
		row(m, "kept");
		await mock.power(m.name, "forceOff").catch(() => undefined);
		await mock.deleteMachine(m.name, { deleteDisks: false });
		await machines.refresh(m.name);
		expect(log.list(m.id, 10).map((l) => l.message)).not.toContain("a line");
	});
});

describe("two reads of the whole list at once", () => {
	test("the one that was asked first and answers last does not replace the newer one", async () => {
		const m = await oneMachine();
		const all = await mock.list();
		const real = mock.list.bind(mock);
		let release: () => void = () => {};
		mock.list = async () => {
			mock.list = real;
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return all;
		};
		const older = machines.refresh();
		await mock.power(m.name, "forceOff").catch(() => undefined);
		await mock.deleteMachine(m.name, { deleteDisks: false });
		await machines.refresh();
		release();
		await older;
		expect(machines.list().map((x) => x.name)).not.toContain(m.name);
	});
});
