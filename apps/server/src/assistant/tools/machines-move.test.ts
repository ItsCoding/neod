import {
	decideApproval,
	type MoveCheckResult,
	type OriginalView,
} from "@neo/shared";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
	createRegistry,
	registerToolModules,
	type ToolCtx,
} from "../registry.js";
import { machineModule } from "./machines.js";

// Moving a machine to another box by a tool: the check of the "Move" window, the move itself and what `machine_get` says about the
// original that stays behind. With full rights the move is not asked about (owner decision 2026-12-26), so what protects the data is
// here: the checks, the exact name and target, the console, and an answer that says what happened. The router is a fake.

const BOX = { id: "box-00000b02", name: "box-2", link: "online" };
const GIB = 2 ** 30;
const NAME = "dev-debian-01";

const OK: MoveCheckResult = {
	checks: [
		{
			id: "space",
			ok: true,
			text: "box-2 has room.",
			fix: null,
			warning: false,
		},
		{
			id: "cpu",
			ok: true,
			text: "The processor there lacks avx512.",
			fix: null,
			warning: true,
		},
	],
	copyBytes: 20 * GIB,
	estimateSeconds: 240,
	bytesPerSecond: 100_000_000,
};
const REFUSED: MoveCheckResult = {
	...OK,
	checks: [
		{
			id: "usb",
			ok: false,
			text: "A USB device is plugged into the machine.",
			fix: "Remove it in Hardware.",
			warning: false,
		},
	],
	estimateSeconds: null,
};

let check: MoveCheckResult;
let jobView: { id: string; state: string; progress: number; message: string };
let originals: () => Promise<Partial<OriginalView>[]>;
let boxes: (typeof BOX)[];
let listed: { name: string; box: string }[];
const move = vi.fn(async (_input: unknown) => ({ jobId: "job-move-1" }));
const moveCheck = vi.fn(async (_input: unknown) => check);

const caller = {
	boxes: { list: async () => boxes },
	machines: {
		places: async () => [],
		list: async () => listed,
		get: async () => ({
			id: "00000000-0000-4000-8000-000000000001",
			name: NAME,
			title: null,
			box: "local",
			state: "running",
			pausedReason: null,
			preset: "linux",
			os: { family: "linux", label: "Debian" },
			arch: "x86_64",
			vcpus: 2,
			memoryMiB: 2048,
			maxMemoryMiB: 2048,
			firmware: "uefi",
			tpm: false,
			autostart: false,
			ip: null,
			snapshotCount: 0,
			clipboard: false,
			disks: [],
			nics: [],
			pendingRestart: [],
		}),
		moveCheck,
		move,
		originals: () => originals(),
	},
	jobs: { get: async () => ({ ...jobView, steps: [], kind: "machine.move" }) },
} as unknown as ToolCtx["caller"];

const registry = createRegistry({ clock: Date.now });
registerToolModules(registry, {}, [
	machineModule({ jobWait: { timeoutMs: 40, pollMs: 5 } }),
]);

const toolCtx = (owner = false): ToolCtx =>
	({
		chatId: "chat-1",
		runId: "run-1",
		signal: new AbortController().signal,
		caller,
		ownerControls: () => owner,
	}) as unknown as ToolCtx;

const def = (name: string) => {
	const tool = registry.tool(name);
	if (!tool) throw new Error(`no tool ${name}`);
	return tool;
};
const run = async (name: string, input: unknown, ctx = toolCtx()) =>
	(await def(name).execute(def(name).input.parse(input), ctx)).text ?? "";
const refusedWith = async (input: unknown, words: string, owner = false) => {
	await expect(
		run("machine_move", input, toolCtx(owner)),
	).rejects.toMatchObject({
		name: "ToolFailure",
		message: expect.stringContaining(words),
	});
	expect(move).not.toHaveBeenCalled();
};

beforeEach(() => {
	check = OK;
	jobView = {
		id: "job-move-1",
		state: "succeeded",
		progress: 100,
		message: "",
	};
	originals = async () => [];
	boxes = [BOX];
	listed = [{ name: NAME, box: "local" }];
	move.mockClear();
	moveCheck.mockClear();
});

describe("machine_move_check", () => {
	test("says what each check found, how much crosses and about how long it takes", async () => {
		const text = await run("machine_move_check", { name: NAME, to: "BOX-2" });
		expect(moveCheck).toHaveBeenCalledWith({
			name: NAME,
			to: BOX.id,
			backup: true,
		});
		expect(text).toContain("ok | box-2 has room.");
		expect(text).toContain("warning | The processor there lacks avx512.");
		expect(text).toContain("20.0 GiB");
		expect(text).toContain("about 4 min");
		expect(def("machine_move_check").risk).toBe("read");
		expect(def("machine_move_check").fullRights).toBeUndefined();
	});

	test("says what to change when a check refuses, and takes 'this server' as the target", async () => {
		check = REFUSED;
		const text = await run("machine_move_check", {
			name: NAME,
			to: "this server",
			backup: false,
		});
		expect(moveCheck).toHaveBeenCalledWith({
			name: NAME,
			to: "local",
			backup: false,
		});
		expect(text).toContain(
			"refused | A USB device is plugged into the machine. Fix: Remove it in Hardware.",
		);
	});
});

describe("machine_move", () => {
	test("needs full rights; runs unasked on Auto only for a machine the owner typed, and says so to the model", () => {
		const tool = def("machine_move");
		expect(tool.fullRights).toBe(true);
		expect(tool.asksUnlessTyped?.({ name: NAME, to: "box-2" } as never)).toBe(
			NAME,
		);
		expect(
			decideApproval({
				level: "auto",
				risk: tool.risk as "control",
				machineGranted: false,
			}),
		).toBe("run");
		expect(tool.machine?.({ name: NAME } as never, { active: undefined })).toBe(
			NAME,
		);
		expect(tool.description).toContain("only when the owner asked");
		expect(tool.description).toContain("typed the machine's name");
	});

	const card = (input: unknown) => {
		const tool = def("machine_move");
		if (!tool.card) throw new Error("no card");
		return tool.card(tool.input.parse(input), "call-1", { caller });
	};

	test("the card says from where to where, how much, how long and that the machine shuts down", async () => {
		expect(await card({ name: NAME, to: "box-2" })).toEqual({
			title: `Move ${NAME} to box-2`,
			lines: [
				{ label: "From", text: "this server" },
				{ label: "To", text: "box-2" },
				{ label: "To copy", text: "20.0 GiB" },
				{ label: "Time", text: "about 4 min" },
				{
					label: "While it moves",
					text: "The machine shuts down and is off until the copy is done.",
				},
				{ label: "Backup", text: "The machine is backed up first." },
				{ label: "Note", text: "The processor there lacks avx512." },
				{
					label: "Why you are asked",
					text: `You have not typed ${NAME} in this chat.`,
				},
			],
		});
		expect(move).not.toHaveBeenCalled();
	});

	test("there is no card for a move that cannot start, only the reason", async () => {
		check = REFUSED;
		await expect(card({ name: NAME, to: "box-2" })).rejects.toMatchObject({
			name: "ToolFailure",
			message: expect.stringContaining("Remove it in Hardware."),
		});
	});

	test("a switch away from Auto while the checks run stops the move", async () => {
		await expect(
			run(
				"machine_move",
				{ name: NAME, to: "box-2" },
				{ ...toolCtx(), stillAllowed: () => false },
			),
		).rejects.toMatchObject({
			name: "ToolFailure",
			message: expect.stringContaining("Nothing was moved"),
		});
		expect(moveCheck).toHaveBeenCalled();
		expect(move).not.toHaveBeenCalled();
	});

	test("looks at the move first: a refused check stops it with its reason", async () => {
		check = REFUSED;
		await refusedWith({ name: NAME, to: "box-2" }, "Remove it in Hardware.");
		expect(moveCheck).toHaveBeenCalledWith({
			name: NAME,
			to: BOX.id,
			backup: true,
		});
	});

	test("takes the box by its exact name only", async () => {
		await refusedWith({ name: NAME, to: "BOX-2" }, "exactly BOX-2");
		await refusedWith({ name: NAME, to: "box" }, "this server, box-2");
		expect(moveCheck).not.toHaveBeenCalled();
	});

	test("moves nothing when two boxes have that name", async () => {
		boxes = [BOX, { ...BOX, id: "box-00000b03" }];
		await refusedWith({ name: NAME, to: "box-2" }, "More than one box");
	});

	test("moves nothing when the name is not exactly one machine's", async () => {
		await refusedWith({ name: "dev-debian", to: "box-2" }, "no machine");
		listed = [
			{ name: NAME, box: "local" },
			{ name: NAME, box: BOX.id },
		];
		await refusedWith({ name: NAME, to: "box-2" }, "More than one machine");
	});

	test("is refused while the owner has the console", async () => {
		await refusedWith({ name: NAME, to: "box-2" }, "console", true);
	});

	test("moves, waits for the job and says from where to where, what is kept and where to go back", async () => {
		const text = await run("machine_move", { name: NAME, to: "box-2" });
		expect(move).toHaveBeenCalledWith({
			name: NAME,
			to: BOX.id,
			backup: true,
			opId: expect.any(String),
		});
		expect(text).toContain(`Moved ${NAME} from this server to box-2.`);
		expect(text).toContain("original is kept on this server");
		expect(text).toContain("go back");
		expect(text).toContain("machine's page");
		// often no card showed them, so the answer carries the remarks of the checks
		expect(text).toContain("The processor there lacks avx512.");
	});

	test("says to a person where the original stays, and the remarks of the checks", async () => {
		const move = def("machine_move");
		const result = await move.execute(
			move.input.parse({ name: NAME, to: "box-2" }),
			toolCtx(),
		);
		expect(result.facts?.job).toMatchObject({
			said: [
				"The original is kept on this server until you delete it.",
				"Go back or delete it on the machine's page.",
			],
			warnings: ["The processor there lacks avx512."],
		});
	});

	test("says that a move failed, with the job's words", async () => {
		jobView = {
			id: "job-move-1",
			state: "failed",
			progress: 30,
			message: "The copy broke off",
		};
		await expect(
			run("machine_move", { name: NAME, to: "box-2" }),
		).rejects.toMatchObject({
			message: expect.stringContaining("The copy broke off"),
		});
	});

	test("hands back the job when the move takes longer than a call may wait", async () => {
		jobView = {
			id: "job-move-1",
			state: "running",
			progress: 30,
			message: "",
		};
		const text = await run("machine_move", { name: NAME, to: "box-2" });
		expect(text).toContain("still being moved");
		expect(text).toContain("from this server to box-2");
		expect(text).toContain("job-move-1");
		expect(text).toContain("job_get");
	});

	test("says to a person that the move goes on when they stopped waiting", async () => {
		jobView = {
			id: "job-move-1",
			state: "running",
			progress: 30,
			message: "",
		};
		const stop = new AbortController();
		stop.abort();
		const move = def("machine_move");
		const result = await move.execute(
			move.input.parse({ name: NAME, to: "box-2" }),
			{ ...toolCtx(), signal: stop.signal },
		);
		expect(result.facts?.job).toMatchObject({
			state: "running",
			id: "job-move-1",
			said: ["You stopped waiting. The move goes on."],
		});
	});
});

describe("machine_get after a move", () => {
	test("says where the original is kept and what it takes", async () => {
		originals = async () => [
			{ name: NAME, fromBox: BOX.id, state: "kept", bytes: 20 * GIB },
		];
		const text = await run("machine_get", { name: NAME });
		expect(text).toContain(
			"Moved from box-2; the original (20.0 GiB) is kept there.",
		);
	});

	test("says nothing of it without a kept original, or with no second box", async () => {
		originals = async () => {
			throw new Error("UNAVAILABLE");
		};
		expect(await run("machine_get", { name: NAME })).not.toContain("original");
	});
});
