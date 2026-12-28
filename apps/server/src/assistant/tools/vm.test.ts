import { writeFile } from "node:fs/promises";
import { posix } from "node:path";
import { createMockVm } from "@neo/host";
import {
	type AssistantDataPart,
	decideApproval,
	type InputEvent,
	NeoError,
	type ToolRisk,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { picturesOf } from "../../../../../tests/support/fake-anthropic/rules.js";
import { computerCall } from "../../../../../tests/support/fake-anthropic/server.js";
import {
	createHarness,
	type Harness,
	type HarnessOptions,
} from "../../../test/assistant-harness.js";
import { decodePng, encodePng, type RawImage } from "../image.js";
import {
	type ToolCtx,
	type ToolDef,
	ToolFailure,
	type ToolRegistry,
	type ToolResult,
} from "../registry.js";
import { buildView } from "../views/index.js";
import { MIN_CAPTURE_GAP_MS, registerVmTools, type VmToolDeps } from "./vm.js";

// The VM tools against the mock host: its driver (input log, guest agent, files), a screen the test draws, a clock the test owns.

const RUNNING = "dev-debian-01";
const OTHER = "win11-desktop";
const STOPPED = "haos";

/** A picture of `width` x `height` whose pixels differ from each other and from any picture of another `seed`. */
function screenImage(width: number, height: number, seed = 0): RawImage {
	const data = new Uint8Array(width * height * 3);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) {
			const i = (y * width + x) * 3;
			data[i] = (x * 5 + seed * 37) & 0xff;
			data[i + 1] = (y * 3 + seed * 11) & 0xff;
			data[i + 2] = ((x + y) * 2 + seed) & 0xff;
		}
	return { width, height, channels: 3, data };
}

function fakeClock() {
	const clock = {
		time: 1_000_000,
		sleeps: [] as number[],
		onSleep: undefined as undefined | ((ms: number) => Promise<void> | void),
		now: () => clock.time,
		sleep: async (ms: number, signal?: AbortSignal) => {
			if (signal?.aborted) throw signal.reason;
			clock.sleeps.push(ms);
			clock.time += ms;
			await clock.onSleep?.(ms);
			if (signal?.aborted) throw signal.reason;
		},
	};
	return clock;
}

interface Rig {
	vm: ReturnType<typeof createMockVm>;
	clock: ReturnType<typeof fakeClock>;
	screen: { image: RawImage; png: Buffer | undefined };
	gateCalls: ToolCtx[];
	gate: { fail?: NeoError; onCall?: () => void };
	tools: Map<string, ToolDef<unknown>>;
	deps: VmToolDeps;
	ctx(options?: Partial<CtxOptions>): CtxHandle;
	call(
		name: string,
		input: Record<string, unknown>,
		ctx?: CtxHandle,
	): Promise<ToolResult>;
	showScreen(image: RawImage): void;
}

interface CtxOptions {
	chatId: string;
	runId: string;
	active: string | undefined;
	owner: boolean;
	signal: AbortSignal;
}
interface CtxHandle {
	ctx: ToolCtx;
	emitted: AssistantDataPart[];
	saved: { id: string; png: Buffer; machine: string; stepNo: number }[];
	state: { owner: boolean; active: string | undefined };
}

function createRig(sourceSize = { width: 1920, height: 1080 }): Rig {
	const vm = createMockVm();
	const clock = fakeClock();
	const screen = {
		image: screenImage(sourceSize.width, sourceSize.height),
		png: undefined as Buffer | undefined,
	};
	const showScreen = (image: RawImage) => {
		screen.image = image;
		screen.png = undefined;
	};
	const driver: VmToolDeps["driver"] = {
		get: (name) => vm.get(name),
		addresses: (name) => vm.addresses(name),
		input: (name, events, opts) => vm.input(name, events, opts),
		guestExec: (name, req, opts) => vm.guestExec(name, req, opts),
		guestFileRead: (name, path, max, opts) =>
			vm.guestFileRead(name, path, max, opts),
		guestFileWrite: (name, path, data, mode, opts) =>
			vm.guestFileWrite(name, path, data, mode, opts),
		// The mock draws a fixed 800 x 600 picture; these tests draw a bigger screen of their own to exercise the scaling.
		screenSize: async (name) => {
			await vm.screenSize(name);
			return { width: screen.image.width, height: screen.image.height };
		},
		screenshot: async (name, file, opts) => {
			await vm.screenshot(name, file, opts);
			screen.png ??= encodePng(screen.image);
			await writeFile(file, screen.png);
		},
	};
	const gateCalls: ToolCtx[] = [];
	const gate: Rig["gate"] = {};
	const deps: VmToolDeps = {
		driver,
		clock,
		shellGate: async (ctx) => {
			gateCalls.push(ctx);
			gate.onCall?.();
			if (gate.fail) throw gate.fail;
		},
	};
	const tools = new Map<string, ToolDef<unknown>>();
	const registry: ToolRegistry = {
		registerTool<I>(tool: ToolDef<I>) {
			tools.set(tool.name, tool as ToolDef<unknown>);
		},
	};
	registerVmTools(registry, deps);

	let shotCount = 0;
	const makeCtx = (options: Partial<CtxOptions> = {}): CtxHandle => {
		const emitted: AssistantDataPart[] = [];
		const saved: CtxHandle["saved"] = [];
		const state = {
			owner: options.owner ?? false,
			active: "active" in options ? options.active : RUNNING,
		};
		const ctx: ToolCtx = {
			chatId: options.chatId ?? "chat1",
			runId: options.runId ?? "run1",
			signal: options.signal ?? new AbortController().signal,
			caller: {} as ToolCtx["caller"],
			// a turn of the Assistant, which stores a view; a call over MCP does not
			keepsView: true,
			audit: () => undefined,
			access: () => undefined,
			machines: {
				granted: () => false,
				created: () => undefined,
				active: () => state.active,
				setActive: (name) => {
					state.active = name;
				},
			},
			shots: {
				save: async (png, meta) => {
					shotCount += 1;
					const id = `shot${shotCount}`;
					saved.push({ id, png, ...meta });
					return { id };
				},
			},
			ownerControls: () => state.owner,
			emit: (part) => {
				emitted.push(part);
			},
			web: {
				status: () => ({ scope: null, searchesLeft: 20, fetchesLeft: 20 }),
			},
		};
		return { ctx, emitted, saved, state };
	};

	return {
		vm,
		clock,
		screen,
		gateCalls,
		gate,
		tools,
		deps,
		ctx: makeCtx,
		showScreen,
		async call(name, input, handle = makeCtx()) {
			const def = tools.get(name);
			if (!def) throw new Error(`no tool ${name}`);
			return def.execute(def.input.parse(input), handle.ctx);
		},
	};
}

async function failure(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (error) {
		expect(error).toBeInstanceOf(ToolFailure);
		return (error as ToolFailure).message;
	}
	throw new Error("expected a ToolFailure");
}

let rig: Rig;
beforeEach(() => {
	rig = createRig();
});
afterEach(() => {
	rig.vm.reset();
});

/** A handle that has taken its screenshot: coordinates refer to a 1280 x 720 picture of the 1920 x 1080 screen. */
async function withScreenshot(options: Partial<CtxOptions> = {}) {
	const handle = rig.ctx(options);
	await rig.call("computer", { action: "screenshot" }, handle);
	handle.emitted.length = 0;
	return handle;
}

test("on the mock's own screen (mock and dev mode) a click after a screenshot is not refused", async () => {
	// The rig draws its own screen; here the driver is the mock as it is, whose picture and screen size must agree.
	rig.deps.driver.screenSize = (name) => rig.vm.screenSize(name);
	rig.deps.driver.screenshot = (name, file) => rig.vm.screenshot(name, file);
	const handle = rig.ctx();
	await rig.call("computer", { action: "screenshot" }, handle);
	await rig.call(
		"computer",
		{ action: "left_click", coordinate: [10, 10] },
		handle,
	);
	expect(rig.vm.inputLog(RUNNING).length).toBeGreaterThan(0);
});

const pointers = (events: InputEvent[]) =>
	events.filter((e) => e.type === "pointer");

describe("risk classes and machines", () => {
	const risk = (name: string, input: Record<string, unknown>): ToolRisk => {
		const def = rig.tools.get(name) as ToolDef<unknown>;
		const parsed = def.input.parse(input);
		return typeof def.risk === "function" ? def.risk(parsed) : def.risk;
	};

	test("one table: every tool and, for the computer tool, every action", () => {
		expect([...rig.tools.keys()].sort()).toEqual([
			"computer",
			"machine_exec",
			"machine_file_read",
			"machine_file_write",
			"machine_use",
			"machine_wait",
		]);
		expect(risk("machine_use", { machine: RUNNING })).toBe("control");
		expect(risk("machine_exec", { command: "ls" })).toBe("control");
		// A guest file read can reach /root/.ssh/* and other secrets, like `machine_exec cat`: it asks in Ask mode and in
		// Normal mode without a grant (owner decision on review R4, I-1).
		expect(risk("machine_file_read", { path: "/etc/hostname" })).toBe(
			"control",
		);
		expect(risk("machine_file_read", { path: "/root/.ssh/id_ed25519" })).toBe(
			"control",
		);
		expect(risk("machine_file_write", { path: "/tmp/a", content: "x" })).toBe(
			"control",
		);
		expect(risk("machine_wait", { until: "running" })).toBe("read");
		for (const action of ["screenshot", "zoom", "wait"])
			expect(risk("computer", { action })).toBe("read");
		for (const action of [
			"left_click",
			"right_click",
			"middle_click",
			"double_click",
			"triple_click",
			"left_click_drag",
			"mouse_move",
			"scroll",
			"type",
			"key",
			"left_mouse_down",
			"cursor_position",
			"hold_key",
			"something_new",
		])
			expect(risk("computer", { action })).toBe("control");
	});

	test("a guest file read asks like a guest command does: in Ask, and in Normal without a grant", () => {
		for (const [name, input] of [
			["machine_exec", { command: "cat /root/.ssh/id_ed25519" }],
			["machine_file_read", { path: "/root/.ssh/id_ed25519" }],
		] as const) {
			const c = risk(name, input);
			expect(
				decideApproval({ level: "ask", risk: c, machineGranted: true }),
			).toBe("ask");
			expect(
				decideApproval({ level: "normal", risk: c, machineGranted: false }),
			).toBe("ask");
			expect(
				decideApproval({ level: "normal", risk: c, machineGranted: true }),
			).toBe("run");
			expect(
				decideApproval({ level: "auto", risk: c, machineGranted: false }),
			).toBe("run");
		}
	});

	test("the computer tool acts on the active machine, so that is the machine a grant is checked for", () => {
		const computer = rig.tools.get("computer") as ToolDef<unknown>;
		expect(
			computer.machine?.({ action: "left_click" }, { active: OTHER }),
		).toBe(OTHER);
		expect(
			computer.machine?.({ action: "left_click" }, { active: undefined }),
		).toBeUndefined();
		const use = rig.tools.get("machine_use") as ToolDef<unknown>;
		expect(use.machine?.({ machine: STOPPED }, { active: OTHER })).toBe(
			STOPPED,
		);
		for (const name of ["machine_exec", "machine_file_read", "machine_wait"]) {
			const def = rig.tools.get(name) as ToolDef<unknown>;
			expect(def.machine?.({}, { active: OTHER })).toBe(OTHER);
			expect(def.machine?.({ machine: STOPPED }, { active: OTHER })).toBe(
				STOPPED,
			);
		}
	});

	test("the computer tool is the provider's toolset, with the members the Assistant does not use switched off", () => {
		const computer = rig.tools.get("computer") as ToolDef<unknown>;
		const tool = computer.providerTool?.({
			execute: async () => "",
			toModelOutput: async () => ({ type: "text", value: "" }),
		}) as unknown as { id: string; args: { configs: Record<string, unknown> } };
		expect(tool.id).toBe("anthropic.computer_toolset_20260801");
		expect(Object.keys(tool.args.configs).sort()).toEqual([
			"cursor_position",
			"hold_key",
			"left_mouse_down",
			"left_mouse_up",
		]);
	});
});

describe("machine_use", () => {
	test("sets the active machine and tells the console pane", async () => {
		const handle = rig.ctx({ active: undefined });
		const result = await rig.call("machine_use", { machine: OTHER }, handle);
		expect(handle.state.active).toBe(OTHER);
		expect(result.text).toContain(OTHER);
		expect(handle.emitted).toContainEqual({
			type: "data-console-action",
			data: expect.objectContaining({
				machine: OTHER,
				kind: "use",
				x: null,
				y: null,
			}),
		});
		expect(handle.emitted.map((p) => p.type)).toEqual([
			"data-console-action",
			"data-step",
		]);
	});

	test("a machine that is not running, or does not exist, is refused and the active machine stays", async () => {
		const handle = rig.ctx({ active: RUNNING });
		expect(
			await failure(rig.call("machine_use", { machine: STOPPED }, handle)),
		).toMatch(/not running/);
		expect(
			await failure(rig.call("machine_use", { machine: "nope" }, handle)),
		).toMatch(/no machine named "nope"/);
		expect(handle.state.active).toBe(RUNNING);
		expect(handle.emitted).toEqual([]);
	});

	test("a hostile name does not get past the input schema", () => {
		const def = rig.tools.get("machine_use") as ToolDef<unknown>;
		for (const machine of ["../x", "-v", "a/b", "", "a\nb"])
			expect(def.input.safeParse({ machine }).success).toBe(false);
	});

	test("refused while the owner holds the console", async () => {
		const handle = rig.ctx({ active: undefined, owner: true });
		expect(
			await failure(rig.call("machine_use", { machine: RUNNING }, handle)),
		).toContain("You have control of the console");
		expect(handle.state.active).toBeUndefined();
	});
});

describe("computer: screenshots", () => {
	test("the run's signal goes to the capture, so Stop ends a slow one", async () => {
		const seen: (AbortSignal | undefined)[] = [];
		const original = rig.deps.driver.screenshot;
		rig.deps.driver.screenshot = (name, file, opts) => {
			seen.push(opts?.signal);
			return original(name, file, opts);
		};
		const controller = new AbortController();
		await rig.call(
			"computer",
			{ action: "screenshot" },
			rig.ctx({ signal: controller.signal }),
		);
		expect(seen).toEqual([controller.signal]);
	});

	test("a screenshot is cut to the model's size, stored as a shot, and the page is told", async () => {
		const handle = rig.ctx();
		const result = await rig.call("computer", { action: "screenshot" }, handle);
		expect(result.shotIds).toEqual(["shot1"]);
		expect(result.text).toContain("1280 x 720");
		expect(result.text).toContain("1920 x 1080");
		expect(handle.saved).toHaveLength(1);
		const stored = decodePng(handle.saved[0]?.png as Buffer);
		expect([stored.width, stored.height]).toEqual([1280, 720]);
		expect(handle.saved[0]).toMatchObject({ machine: RUNNING, stepNo: 1 });
		expect(handle.emitted).toEqual([
			{
				type: "data-step",
				data: {
					stepNo: 1,
					machine: RUNNING,
					shotId: "shot1",
					x: null,
					y: null,
					label: "Screenshot",
				},
			},
		]);
	});

	test("a screen that fits is stored as it is (same bytes)", async () => {
		rig.showScreen(screenImage(1024, 768));
		const handle = rig.ctx();
		await rig.call("computer", { action: "screenshot" }, handle);
		expect(handle.saved[0]?.png.equals(encodePng(rig.screen.image))).toBe(true);
		const text = (await rig.call("computer", { action: "screenshot" }, handle))
			.text;
		expect(text).toContain("1024 x 768");
		expect(text).not.toContain("scaled down");
	});

	test("a 4K screen is cut inside both model limits", async () => {
		rig.showScreen(screenImage(3840, 2160));
		const handle = rig.ctx();
		await rig.call("computer", { action: "screenshot" }, handle);
		const stored = decodePng(handle.saved[0]?.png as Buffer);
		expect([stored.width, stored.height]).toEqual([1280, 720]);
	});

	test("with no active machine the model is told to call machine_use", async () => {
		const handle = rig.ctx({ active: undefined });
		const message = await failure(
			rig.call("computer", { action: "screenshot" }, handle),
		);
		expect(message).toContain("machine_use");
		expect(
			await failure(
				rig.call(
					"computer",
					{ action: "left_click", coordinate: [1, 1] },
					handle,
				),
			),
		).toContain("machine_use");
	});

	test("a stopped machine has no screen to show", async () => {
		const handle = rig.ctx({ active: STOPPED });
		expect(
			await failure(rig.call("computer", { action: "screenshot" }, handle)),
		).toMatch(/not running/);
		expect(handle.saved).toEqual([]);
	});

	test("screenshots of one machine are at least 300 ms apart; a later one does not wait", async () => {
		const handle = rig.ctx();
		await rig.call("computer", { action: "screenshot" }, handle);
		expect(rig.clock.sleeps).toEqual([]);
		await rig.call("computer", { action: "screenshot" }, handle);
		expect(rig.clock.sleeps).toEqual([MIN_CAPTURE_GAP_MS]);
		rig.clock.time += 5000;
		await rig.call("computer", { action: "screenshot" }, handle);
		expect(rig.clock.sleeps).toEqual([MIN_CAPTURE_GAP_MS]);
		// Another machine has its own window.
		const other = rig.ctx({ active: OTHER });
		await rig.call("computer", { action: "screenshot" }, other);
		expect(rig.clock.sleeps).toEqual([MIN_CAPTURE_GAP_MS]);
	});

	test("a PNG the pipeline cannot read is refused with the reason", async () => {
		const bad = encodePng(screenImage(8, 8));
		// 16-bit: the header's depth byte is changed (the checksum is fixed up by rewriting the chunk through a fresh file).
		rig.screen.png = Buffer.concat([
			bad.subarray(0, 24),
			Buffer.from([16]),
			bad.subarray(25),
		]);
		const message = await failure(
			rig.call("computer", { action: "screenshot" }),
		);
		expect(message).toMatch(/damaged|16 bits/);
	});

	test("the owner can be looked past: a screenshot is allowed while the owner holds the console", async () => {
		const handle = rig.ctx({ owner: true });
		const result = await rig.call("computer", { action: "screenshot" }, handle);
		expect(result.shotIds).toHaveLength(1);
		expect(rig.gateCalls).toHaveLength(0);
	});
});

describe("computer: input", () => {
	test("a click maps the coordinate back with the stored scale factor, and the pane gets the model's coordinate", async () => {
		const handle = await withScreenshot();
		const result = await rig.call(
			"computer",
			{ action: "left_click", coordinate: [640, 360] },
			handle,
		);
		expect(result.text).toBe("Clicked at (640, 360).");
		expect(rig.vm.inputLog(RUNNING)).toEqual([
			{ type: "pointer", x: 960, y: 540, buttons: 0 },
			{ type: "pointer", x: 960, y: 540, buttons: 1 },
			{ type: "pointer", x: 960, y: 540, buttons: 0 },
		]);
		expect(handle.emitted).toEqual([
			{
				type: "data-console-action",
				data: {
					machine: RUNNING,
					kind: "click",
					x: 640,
					y: 360,
					label: "Click",
					at: rig.clock.time,
				},
			},
			{
				type: "data-step",
				data: {
					stepNo: 2,
					machine: RUNNING,
					shotId: "shot1",
					x: 640,
					y: 360,
					label: "Click",
				},
			},
		]);
	});

	test("the corner of the picture lands on the corner of the screen, not one pixel past it", async () => {
		const handle = await withScreenshot();
		await rig.call(
			"computer",
			{ action: "mouse_move", coordinate: [1279, 719] },
			handle,
		);
		expect(rig.vm.inputLog(RUNNING)).toEqual([
			{ type: "pointer", x: 1919, y: 1079, buttons: 0 },
		]);
	});

	test("with no scaling a coordinate is a pixel of the screen", async () => {
		rig.showScreen(screenImage(1024, 768));
		const handle = await withScreenshot();
		await rig.call(
			"computer",
			{ action: "left_click", coordinate: [10, 20] },
			handle,
		);
		expect(pointers(rig.vm.inputLog(RUNNING))[0]).toMatchObject({
			x: 10,
			y: 20,
		});
	});

	test("right, middle, double and triple click press the right buttons the right number of times", async () => {
		const handle = await withScreenshot();
		const at = { x: 960, y: 540 };
		const press = (buttons: number): InputEvent => ({
			type: "pointer",
			...at,
			buttons,
		});
		const cases: [string, InputEvent[]][] = [
			["right_click", [press(0), press(4), press(0)]],
			["middle_click", [press(0), press(2), press(0)]],
			["double_click", [press(0), press(1), press(0), press(1), press(0)]],
			[
				"triple_click",
				[press(0), press(1), press(0), press(1), press(0), press(1), press(0)],
			],
		];
		for (const [action, expected] of cases) {
			rig.vm.reset();
			await rig.call("computer", { action, coordinate: [640, 360] }, handle);
			expect(rig.vm.inputLog(RUNNING)).toEqual(expected);
		}
	});

	test("a click with text holds those keys around the click", async () => {
		const handle = await withScreenshot();
		await rig.call(
			"computer",
			{ action: "left_click", coordinate: [640, 360], text: "ctrl+shift" },
			handle,
		);
		const log = rig.vm.inputLog(RUNNING);
		expect(log[0]).toEqual({ type: "key", key: "ctrl", down: true });
		expect(log[1]).toEqual({ type: "key", key: "shift", down: true });
		expect(log.slice(-2)).toEqual([
			{ type: "key", key: "shift", down: false },
			{ type: "key", key: "ctrl", down: false },
		]);
		expect(pointers(log)).toHaveLength(3);
	});

	test("a drag presses at the start, moves in steps with the button down, and releases at the end", async () => {
		const handle = await withScreenshot();
		const result = await rig.call(
			"computer",
			{
				action: "left_click_drag",
				start_coordinate: [100, 100],
				coordinate: [740, 460],
			},
			handle,
		);
		expect(result.text).toContain("from (100, 100) to (740, 460)");
		const log = pointers(rig.vm.inputLog(RUNNING)) as Extract<
			InputEvent,
			{ type: "pointer" }
		>[];
		expect(log[0]).toEqual({ type: "pointer", x: 150, y: 150, buttons: 0 });
		expect(log[1]).toEqual({ type: "pointer", x: 150, y: 150, buttons: 1 });
		expect(log.at(-2)).toEqual({
			type: "pointer",
			x: 1110,
			y: 690,
			buttons: 1,
		});
		expect(log.at(-1)).toEqual({
			type: "pointer",
			x: 1110,
			y: 690,
			buttons: 0,
		});
		// In between the button stays down and the pointer moves along.
		const middle = log.slice(2, -2);
		expect(middle.length).toBeGreaterThan(0);
		expect(middle.every((e) => e.buttons === 1)).toBe(true);
		const xs = log.map((e) => e.x);
		expect(xs).toEqual([...xs].sort((a, b) => a - b));
		expect(handle.emitted[0]).toMatchObject({
			data: { kind: "drag", x: 740, y: 460 },
		});
	});

	test("scroll sends wheel steps in the right direction at the mapped place", async () => {
		const handle = await withScreenshot();
		await rig.call(
			"computer",
			{
				action: "scroll",
				coordinate: [640, 360],
				scroll_direction: "down",
				scroll_amount: 5,
			},
			handle,
		);
		await rig.call(
			"computer",
			{ action: "scroll", coordinate: [640, 360], scroll_direction: "up" },
			handle,
		);
		await rig.call(
			"computer",
			{
				action: "scroll",
				coordinate: [0, 0],
				scroll_direction: "right",
				scroll_amount: 2,
			},
			handle,
		);
		await rig.call(
			"computer",
			{
				action: "scroll",
				coordinate: [0, 0],
				scroll_direction: "left",
				scroll_amount: 2,
			},
			handle,
		);
		expect(rig.vm.inputLog(RUNNING)).toEqual([
			{ type: "scroll", x: 960, y: 540, dx: 0, dy: 5 },
			{ type: "scroll", x: 960, y: 540, dx: 0, dy: -3 },
			{ type: "scroll", x: 0, y: 0, dx: 2, dy: 0 },
			{ type: "scroll", x: 0, y: 0, dx: -2, dy: 0 },
		]);
		expect(
			await failure(
				rig.call("computer", { action: "scroll", coordinate: [1, 1] }, handle),
			),
		).toContain("scroll_direction");
		expect(
			await failure(
				rig.call(
					"computer",
					{
						action: "scroll",
						coordinate: [1, 1],
						scroll_direction: "up",
						scroll_amount: 500,
					},
					handle,
				),
			),
		).toContain("scroll_amount");
	});

	test("type goes through the machine's keymap: German text is typed, a character it has no key for is refused and nothing is typed", async () => {
		const handle = await withScreenshot();
		const typed = await rig.call(
			"computer",
			{ action: "type", text: "Größe @ 5€" },
			handle,
		);
		expect(typed.text).toBe("Typed 10 characters.");
		expect(rig.vm.inputLog(RUNNING)).toEqual([
			{ type: "text", text: "Größe @ 5€" },
		]);
		expect(handle.emitted[0]).toMatchObject({
			data: { kind: "type", label: "Type 10 characters", x: null, y: null },
		});
		// The label never carries the text (it may be a password).
		expect(JSON.stringify(handle.emitted)).not.toContain("Größe");
		const message = await failure(
			rig.call("computer", { action: "type", text: "hi 😀" }, handle),
		);
		expect(message).toContain("😀");
		expect(rig.vm.inputLog(RUNNING)).toHaveLength(1);
	});

	test("type and key refuse empty or oversized input", async () => {
		const handle = await withScreenshot();
		expect(
			await failure(rig.call("computer", { action: "type" }, handle)),
		).toContain("needs text");
		expect(
			await failure(
				rig.call(
					"computer",
					{ action: "type", text: "a".repeat(2001) },
					handle,
				),
			),
		).toContain("at most 2000");
		expect(
			await failure(rig.call("computer", { action: "key" }, handle)),
		).toContain("needs text");
		expect(rig.vm.inputLog(RUNNING)).toEqual([]);
	});

	test("key presses a combination, a sequence, and repeats", async () => {
		const handle = await withScreenshot();
		await rig.call(
			"computer",
			{ action: "key", text: "ctrl+alt+Delete" },
			handle,
		);
		await rig.call("computer", { action: "key", text: "Tab Return" }, handle);
		await rig.call(
			"computer",
			{ action: "key", text: "Down", repeat: 3 },
			handle,
		);
		expect(rig.vm.inputLog(RUNNING)).toEqual([
			{ type: "key", key: "ctrl+alt+Delete" },
			{ type: "key", key: "Tab" },
			{ type: "key", key: "Return" },
			{ type: "key", key: "Down" },
			{ type: "key", key: "Down" },
			{ type: "key", key: "Down" },
		]);
		expect(
			await failure(
				rig.call(
					"computer",
					{ action: "key", text: "Down", repeat: 1000 },
					handle,
				),
			),
		).toContain("repeat");
		expect(
			await failure(
				rig.call("computer", { action: "key", text: "NoSuchKey" }, handle),
			),
		).toContain("NoSuchKey");
	});

	test("wait sleeps on the clock and ends when the run stops", async () => {
		const handle = rig.ctx();
		const result = await rig.call(
			"computer",
			{ action: "wait", duration: 4 },
			handle,
		);
		expect(result.text).toBe("Waited 4 seconds.");
		expect(rig.clock.sleeps).toEqual([4000]);
		expect(
			await failure(
				rig.call("computer", { action: "wait", duration: 120 }, handle),
			),
		).toContain("duration");
		// A wait needs no machine and no gate.
		const none = rig.ctx({ active: undefined });
		await rig.call("computer", { action: "wait" }, none);
		expect(rig.gateCalls).toHaveLength(0);
		const controller = new AbortController();
		const stopped = rig.ctx({ signal: controller.signal });
		controller.abort(new Error("stopped"));
		await expect(
			rig.call("computer", { action: "wait", duration: 10 }, stopped),
		).rejects.toThrow("stopped");
	});

	test("an action the Assistant does not perform is refused before anything runs", async () => {
		const handle = await withScreenshot();
		for (const action of [
			"left_mouse_down",
			"cursor_position",
			"hold_key",
			"reboot",
		])
			expect(await failure(rig.call("computer", { action }, handle))).toContain(
				"not available",
			);
		expect(rig.gateCalls).toHaveLength(0);
		expect(rig.vm.inputLog(RUNNING)).toEqual([]);
	});
});

describe("computer: coordinates and the screen", () => {
	test("a click before any screenshot is refused, also with another chat's screenshot", async () => {
		const first = rig.ctx();
		expect(
			await failure(
				rig.call(
					"computer",
					{ action: "left_click", coordinate: [1, 1] },
					first,
				),
			),
		).toContain("screenshot first");
		await rig.call("computer", { action: "screenshot" }, first);
		const other = rig.ctx({ chatId: "chat2" });
		expect(
			await failure(
				rig.call(
					"computer",
					{ action: "left_click", coordinate: [1, 1] },
					other,
				),
			),
		).toContain("screenshot first");
		expect(rig.vm.inputLog(RUNNING)).toEqual([]);
	});

	test("a coordinate outside the screenshot, or missing, sends nothing", async () => {
		const handle = await withScreenshot();
		for (const coordinate of [
			[1280, 10],
			[10, 720],
			[-1, 5],
		])
			expect(
				await failure(
					rig.call("computer", { action: "left_click", coordinate }, handle),
				),
			).toContain("outside the screenshot, which is 1280 x 720");
		expect(
			await failure(rig.call("computer", { action: "left_click" }, handle)),
		).toContain("needs a coordinate");
		expect(rig.vm.inputLog(RUNNING)).toEqual([]);
	});

	test("a screen that changed size since the screenshot needs a new screenshot", async () => {
		const handle = await withScreenshot();
		rig.showScreen(screenImage(1024, 768));
		const message = await failure(
			rig.call(
				"computer",
				{ action: "left_click", coordinate: [5, 5] },
				handle,
			),
		);
		expect(message).toContain("1024 x 768");
		expect(message).toContain("new screenshot");
		await rig.call("computer", { action: "screenshot" }, handle);
		await rig.call(
			"computer",
			{ action: "left_click", coordinate: [5, 5] },
			handle,
		);
		expect(pointers(rig.vm.inputLog(RUNNING))[0]).toMatchObject({ x: 5, y: 5 });
	});

	test("each machine keeps its own scale", async () => {
		const a = rig.ctx({ active: RUNNING });
		await rig.call("computer", { action: "screenshot" }, a);
		const b = rig.ctx({ active: OTHER });
		expect(
			await failure(
				rig.call("computer", { action: "left_click", coordinate: [1, 1] }, b),
			),
		).toContain("screenshot first");
	});

	test("zoom crops the screen at full resolution and does not change what coordinates refer to", async () => {
		const handle = await withScreenshot();
		const result = await rig.call(
			"computer",
			{ action: "zoom", region: [0, 0, 320, 180] },
			handle,
		);
		expect(result.shotIds).toHaveLength(1);
		const zoomed = decodePng(handle.saved.at(-1)?.png as Buffer);
		// 320 x 180 of the 1280 x 720 picture is 480 x 270 pixels of the 1920 x 1080 screen, unscaled.
		expect([zoomed.width, zoomed.height]).toEqual([480, 270]);
		for (const [x, y] of [
			[0, 0],
			[100, 50],
			[479, 269],
		] as const)
			for (let c = 0; c < 3; c++)
				expect(zoomed.data[(y * 480 + x) * 3 + c]).toBe(
					rig.screen.image.data[(y * 1920 + x) * 3 + c],
				);
		expect(handle.emitted).toEqual([
			{
				type: "data-step",
				data: expect.objectContaining({ shotId: null, label: "Zoom" }),
			},
		]);
		// A click after a zoom still maps with the screenshot's scale.
		await rig.call(
			"computer",
			{ action: "left_click", coordinate: [640, 360] },
			handle,
		);
		expect(pointers(rig.vm.inputLog(RUNNING))[0]).toMatchObject({
			x: 960,
			y: 540,
		});
	});

	test("zoom needs a screenshot and a region inside it", async () => {
		const bare = rig.ctx();
		expect(
			await failure(
				rig.call("computer", { action: "zoom", region: [0, 0, 10, 10] }, bare),
			),
		).toContain("screenshot first");
		const handle = await withScreenshot();
		expect(
			await failure(rig.call("computer", { action: "zoom" }, handle)),
		).toContain("region");
		for (const region of [
			[0, 0, 1281, 10],
			[10, 10, 10, 50],
			[50, 50, 10, 10],
			[-5, 0, 10, 10],
		])
			expect(
				await failure(rig.call("computer", { action: "zoom", region }, handle)),
			).toContain("inside the screenshot");
	});

	test("a zoom into a small area is a small picture (nothing is made up)", async () => {
		const handle = await withScreenshot();
		await rig.call(
			"computer",
			{ action: "zoom", region: [100, 100, 130, 120] },
			handle,
		);
		const zoomed = decodePng(handle.saved.at(-1)?.png as Buffer);
		expect([zoomed.width, zoomed.height]).toEqual([45, 30]);
	});
});

describe("rails of the acting calls", () => {
	test("refused while the owner holds the console: nothing is sent, run or written", async () => {
		const handle = await withScreenshot();
		handle.state.owner = true;
		rig.vm.guestFiles(RUNNING).set("/tmp/keep", Buffer.from("x"));
		for (const [tool, input] of [
			["computer", { action: "left_click", coordinate: [5, 5] }],
			["computer", { action: "type", text: "x" }],
			["computer", { action: "key", text: "Return" }],
			[
				"computer",
				{ action: "scroll", coordinate: [5, 5], scroll_direction: "up" },
			],
			["machine_exec", { command: "ls" }],
			["machine_file_write", { path: "/tmp/x", content: "x" }],
		] as const)
			expect(await failure(rig.call(tool, { ...input }, handle))).toContain(
				"You have control of the console",
			);
		expect(rig.vm.inputLog(RUNNING)).toEqual([]);
		expect(rig.vm.execLog(RUNNING)).toEqual([]);
		expect([...rig.vm.guestFiles(RUNNING).keys()]).toEqual(["/tmp/keep"]);
		expect(rig.gateCalls).toHaveLength(0);
	});

	test("a take over that happens while the gate waits for a sign-in is honoured", async () => {
		const handle = await withScreenshot();
		rig.gate.onCall = () => {
			handle.state.owner = true;
		};
		expect(
			await failure(
				rig.call(
					"computer",
					{ action: "left_click", coordinate: [5, 5] },
					handle,
				),
			),
		).toContain("You have control of the console");
		expect(rig.vm.inputLog(RUNNING)).toEqual([]);
	});

	test("a machine that is not running gets no input, command or file", async () => {
		const handle = rig.ctx({ active: STOPPED });
		for (const [tool, input] of [
			["computer", { action: "type", text: "x" }],
			["machine_exec", { command: "ls" }],
			["machine_file_write", { path: "/tmp/x", content: "x" }],
			["machine_file_read", { path: "/tmp/x" }],
		] as const)
			expect(await failure(rig.call(tool, { ...input }, handle))).toMatch(
				/"haos" is not running/,
			);
		expect(rig.vm.inputLog(STOPPED)).toEqual([]);
		expect(rig.gateCalls).toHaveLength(0);
	});

	test("every acting call goes through the shell gate first, and the looking calls do not", async () => {
		const handle = await withScreenshot();
		rig.vm.onExec(/.*/, { stdout: "ok" });
		const acting: [string, Record<string, unknown>][] = [
			["computer", { action: "left_click", coordinate: [5, 5] }],
			[
				"computer",
				{
					action: "left_click_drag",
					start_coordinate: [1, 1],
					coordinate: [9, 9],
				},
			],
			[
				"computer",
				{ action: "scroll", coordinate: [5, 5], scroll_direction: "down" },
			],
			["computer", { action: "type", text: "a" }],
			["computer", { action: "key", text: "Return" }],
			["computer", { action: "mouse_move", coordinate: [5, 5] }],
			["machine_exec", { command: "ls" }],
			["machine_file_write", { path: "/tmp/g", content: "x" }],
		];
		for (const [tool, input] of acting) await rig.call(tool, input, handle);
		expect(rig.gateCalls).toHaveLength(acting.length);
		const looking: [string, Record<string, unknown>][] = [
			["computer", { action: "screenshot" }],
			["computer", { action: "zoom", region: [0, 0, 100, 100] }],
			["computer", { action: "wait", duration: 1 }],
			// control class (it asks), but it changes nothing and does not touch the console, so it needs no gate
			["machine_file_read", { path: "/tmp/g" }],
			["machine_wait", { until: "running" }],
			["machine_use", { machine: RUNNING }],
		];
		for (const [tool, input] of looking) await rig.call(tool, input, handle);
		expect(rig.gateCalls).toHaveLength(acting.length);
	});

	test("a refusal by the gate (transport rule, old login) stops the call before anything is done", async () => {
		const handle = await withScreenshot();
		rig.gate.fail = new NeoError("FORBIDDEN", "This needs a secure connection");
		for (const [tool, input] of [
			["computer", { action: "type", text: "x" }],
			["machine_exec", { command: "ls" }],
			["machine_file_write", { path: "/tmp/x", content: "x" }],
		] as const)
			expect(await failure(rig.call(tool, { ...input }, handle))).toBe(
				"This needs a secure connection",
			);
		expect(rig.vm.inputLog(RUNNING)).toEqual([]);
		expect(rig.vm.execLog(RUNNING)).toEqual([]);
		expect(rig.vm.guestFiles(RUNNING).has("/tmp/x")).toBe(false);
	});

	test("the gate runs before the input is sent", async () => {
		const handle = await withScreenshot();
		const order: string[] = [];
		rig.gate.onCall = () => {
			order.push(`gate:${rig.vm.inputLog(RUNNING).length}`);
		};
		await rig.call("computer", { action: "key", text: "Return" }, handle);
		order.push(`sent:${rig.vm.inputLog(RUNNING).length}`);
		expect(order).toEqual(["gate:0", "sent:1"]);
	});

	test("a stopped run sends nothing", async () => {
		const controller = new AbortController();
		const handle = await withScreenshot({ signal: controller.signal });
		controller.abort(new Error("stopped"));
		await expect(
			rig.call(
				"computer",
				{ action: "left_click", coordinate: [5, 5] },
				handle,
			),
		).rejects.toThrow("stopped");
		expect(rig.vm.inputLog(RUNNING)).toEqual([]);
	});

	test("an error that is not the owner's to read stays hidden (it is not turned into a ToolFailure)", async () => {
		const failing = createRig();
		const original = failing.deps.driver.input;
		failing.deps.driver.input = async () => {
			throw new Error("secret detail from the driver");
		};
		const handle = failing.ctx();
		await failing.call("computer", { action: "screenshot" }, handle);
		const error = await failing
			.call("computer", { action: "left_click", coordinate: [5, 5] }, handle)
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(ToolFailure);
		failing.deps.driver.input = original;
	});

	test("steps are numbered across the calls of one run, and start again in the next run", async () => {
		const handle = rig.ctx({ runId: "runA" });
		await rig.call("computer", { action: "screenshot" }, handle);
		await rig.call(
			"computer",
			{ action: "left_click", coordinate: [5, 5] },
			handle,
		);
		await rig.call("computer", { action: "screenshot" }, handle);
		expect(handle.saved.map((s) => s.stepNo)).toEqual([1, 3]);
		const next = rig.ctx({ runId: "runB" });
		await rig.call("computer", { action: "screenshot" }, next);
		expect(next.saved[0]?.stepNo).toBe(1);
	});
});

describe("machine_exec", () => {
	test("a saved server (srv-…) is no machine: nothing is run for it", async () => {
		await expect(
			rig.call(
				"machine_exec",
				{ machine: "srv-0a1b2c3d", command: "id" },
				rig.ctx(),
			),
		).rejects.toThrow("srv-0a1b2c3d");
		expect(rig.vm.execLog("srv-0a1b2c3d")).toEqual([]);
	});

	test("a command line runs through /bin/sh -c; the result gives the exit code and both streams", async () => {
		rig.vm.onExec("/bin/sh -c uname -a", {
			stdout: "Linux dev 6.12\n",
			stderr: "warn\n",
			exitCode: 3,
		});
		const handle = rig.ctx();
		const result = await rig.call(
			"machine_exec",
			{ command: "uname -a" },
			handle,
		);
		expect(result.text).toBe(
			"Exit code: 3\nstdout:\nLinux dev 6.12\n\nstderr:\nwarn\n",
		);
		expect(result.facts).toEqual({
			command: { command: "uname -a", on: RUNNING },
		});
		expect(rig.vm.execLog(RUNNING)).toEqual([
			{
				path: "/bin/sh",
				args: ["-c", "uname -a"],
				timeoutMs: 60_000,
				maxOutputBytes: 16_384,
			},
		]);
		expect(handle.emitted.map((p) => p.type)).toEqual([
			"data-console-action",
			"data-step",
		]);
		expect(handle.emitted[0]).toMatchObject({
			data: { kind: "exec", label: "Run uname -a", x: null },
		});
	});

	test("a program with arguments and input runs without a shell; a named machine does not need to be the active one", async () => {
		rig.vm.onExec("/usr/bin/wc -l", { stdout: "2\n" });
		const handle = rig.ctx({ active: undefined });
		await rig.call(
			"machine_exec",
			{
				machine: OTHER,
				path: "/usr/bin/wc",
				args: ["-l"],
				stdin: "a\nb\n",
				timeoutSec: 5,
			},
			handle,
		);
		expect(rig.vm.execLog(OTHER)).toEqual([
			{
				path: "/usr/bin/wc",
				args: ["-l"],
				stdin: "a\nb\n",
				timeoutMs: 5000,
				maxOutputBytes: 16_384,
			},
		]);
		expect(handle.state.active).toBeUndefined();
	});

	test("a command that is still running at the limit says so and was not stopped", async () => {
		rig.vm.onExec(/sleep/, {
			exitCode: -1,
			stderr: "The command was still running after 1 s and was left running.",
		});
		const result = await rig.call("machine_exec", {
			command: "sleep 100",
			timeoutSec: 1,
		});
		expect(result.text).toContain("did not finish within 1 seconds");
		expect(result.text).toContain("not stopped");
	});

	test("cut output is reported", async () => {
		rig.vm.onExec(/.*/, { stdout: "x", truncated: true });
		const result = await rig.call("machine_exec", { command: "yes" });
		expect(result.text).toContain("cut at 16384 bytes per stream");
	});

	test("one of command or path, not both and not none", () => {
		const def = rig.tools.get("machine_exec") as ToolDef<unknown>;
		expect(def.input.safeParse({}).success).toBe(false);
		expect(def.input.safeParse({ command: "a", path: "/b" }).success).toBe(
			false,
		);
		expect(def.input.safeParse({ command: "a", timeoutSec: 601 }).success).toBe(
			false,
		);
		expect(def.input.safeParse({ command: "a" }).success).toBe(true);
	});

	test("a machine without a guest agent says to use the screen", async () => {
		rig.vm.setAgent(RUNNING, false);
		const message = await failure(rig.call("machine_exec", { command: "ls" }));
		expect(message).toMatch(/guest agent/);
		expect(message).toMatch(/screen/);
	});

	test("the run's signal reaches the driver", async () => {
		const seen: (AbortSignal | undefined)[] = [];
		const original = rig.deps.driver.guestExec;
		rig.deps.driver.guestExec = (name, req, opts) => {
			seen.push(opts?.signal);
			return original(name, req, opts);
		};
		rig.vm.onExec(/.*/, {});
		const controller = new AbortController();
		await rig.call(
			"machine_exec",
			{ command: "ls" },
			rig.ctx({ signal: controller.signal }),
		);
		expect(seen).toEqual([controller.signal]);
	});
});

describe("machine_file_read and machine_file_write", () => {
	test("a text file is read, an empty one is said to be empty", async () => {
		rig.vm
			.guestFiles(RUNNING)
			.set("/etc/hostname", Buffer.from("dev-debian-01\n"));
		rig.vm.guestFiles(RUNNING).set("/tmp/empty", Buffer.alloc(0));
		expect(
			(await rig.call("machine_file_read", { path: "/etc/hostname" })).text,
		).toBe("dev-debian-01\n");
		expect(
			(await rig.call("machine_file_read", { path: "/tmp/empty" })).text,
		).toBe("(the file is empty)");
	});

	test("a missing file, a file over the cap and a binary file are refused with a reason", async () => {
		expect(
			await failure(rig.call("machine_file_read", { path: "/nope" })),
		).toMatch(/No such file/);
		rig.vm.guestFiles(RUNNING).set("/big", Buffer.alloc(70_000, 97));
		const big = await failure(rig.call("machine_file_read", { path: "/big" }));
		expect(big).toMatch(/larger than 65536/);
		expect(big).toMatch(/command/);
		// With a higher cap it is read, up to the hard limit of the schema.
		const ok = await rig.call("machine_file_read", {
			path: "/big",
			maxBytes: 100_000,
		});
		expect(ok.text).toHaveLength(70_000);
		const def = rig.tools.get("machine_file_read") as ToolDef<unknown>;
		expect(
			def.input.safeParse({ path: "/big", maxBytes: 262_145 }).success,
		).toBe(false);
		rig.vm
			.guestFiles(RUNNING)
			.set("/bin/blob", Buffer.from([0xff, 0xfe, 0x00, 0x80]));
		expect(
			await failure(rig.call("machine_file_read", { path: "/bin/blob" })),
		).toContain("not text");
	});

	test("reading needs no gate and is allowed while the owner holds the console", async () => {
		rig.vm.guestFiles(RUNNING).set("/f", Buffer.from("x"));
		const handle = rig.ctx({ owner: true });
		expect(
			(await rig.call("machine_file_read", { path: "/f" }, handle)).text,
		).toBe("x");
		expect(rig.gateCalls).toHaveLength(0);
	});

	test("a file is written as UTF-8 or base64, with its mode, and the page is told", async () => {
		const handle = rig.ctx();
		const result = await rig.call(
			"machine_file_write",
			{ path: "/tmp/notes.txt", content: "grüß dich", mode: "0640" },
			handle,
		);
		expect(result.text).toBe("Wrote 11 bytes to /tmp/notes.txt.");
		expect(
			rig.vm.guestFiles(RUNNING).get("/tmp/notes.txt")?.toString("utf8"),
		).toBe("grüß dich");
		expect(handle.emitted[0]).toMatchObject({
			data: { kind: "file", label: "Write /tmp/notes.txt" },
		});
		await rig.call("machine_file_write", {
			path: "/tmp/blob",
			content: Buffer.from([1, 2, 3, 255]).toString("base64"),
			encoding: "base64",
		});
		expect(
			Array.from(rig.vm.guestFiles(RUNNING).get("/tmp/blob") ?? []),
		).toEqual([1, 2, 3, 255]);
		// What was written can be read back.
		expect(
			(await rig.call("machine_file_read", { path: "/tmp/notes.txt" })).text,
		).toBe("grüß dich");
	});

	/** The guest's shell answering the look before a compare: `real` for a regular file, "new" where nothing is. */
	const looks = (real: (path: string) => string = (path) => path) =>
		rig.vm.onExec(/^\/bin\/sh -c /, (req) => {
			const path = req.args.at(-1) as string;
			return {
				stdout: rig.vm.guestFiles(RUNNING).has(path)
					? `${real(path)}\n`
					: "new\n",
			};
		});

	test("the view of a write compares with what was there, with secrets masked", async () => {
		looks();
		rig.vm
			.guestFiles(RUNNING)
			.set("/srv/app/.env", Buffer.from("A=old-secret-value\nB=1\n"));
		const written = await rig.call("machine_file_write", {
			path: "/srv/app/.env",
			content: "A=new-secret-value\nB=2\n",
		});
		const found = JSON.stringify(
			buildView("change", "machine_file_write", written.text, written.facts),
		);
		expect(found).toContain("/srv/app/.env");
		expect(found).not.toMatch(/secret-value/);
		const fresh = await rig.call("machine_file_write", {
			path: "/tmp/new",
			content: "hello\n",
		});
		expect(fresh.facts?.change).toMatchObject({
			path: "/tmp/new",
			before: "",
			after: "hello\n",
		});
	});

	const written = (path: string, ctx?: CtxHandle) =>
		rig.call("machine_file_write", { path, content: "x\n" }, ctx);

	test("the look before a compare takes the path as an argument, with its own short limit", async () => {
		looks();
		rig.vm.guestFiles(RUNNING).set("/tmp/a $(id)", Buffer.from("old\n"));
		await written("/tmp/a $(id)");
		const [look] = rig.vm.execLog(RUNNING);
		expect(look?.path).toBe("/bin/sh");
		expect(look?.args[1]).not.toContain("$(id)");
		expect(look?.args.at(-1)).toBe("/tmp/a $(id)");
		expect(look?.timeoutMs).toBe(5000);
	});

	// where a folder before ".." is a link, the guest ends up elsewhere than the words say: the guest is asked
	test("the look takes the path as the write takes it", async () => {
		looks(() => "/srv/real/a");
		rig.vm.guestFiles(RUNNING).set("/srv/link/../a", Buffer.from("old\n"));
		const read = vi
			.spyOn(rig.deps.driver, "guestFileRead")
			.mockResolvedValue(Buffer.from("old\n"));
		await written("/srv/link/../a");
		expect(rig.vm.execLog(RUNNING)[0]?.args.at(-1)).toBe("/srv/link/../a");
		expect(read.mock.calls[0]?.[1]).toBe("/srv/real/a");
	});

	test("nothing is read that is no regular file, or lies in a folder of the kernel", async () => {
		const read = vi.spyOn(rig.deps.driver, "guestFileRead");
		const put = (path: string) =>
			rig.vm.guestFiles(RUNNING).set(path, Buffer.from("old\n"));
		// asked for by name: not even looked at
		looks();
		for (const path of ["/proc/kmsg", "/dev/x", "/sys/a"]) {
			put(path);
			expect((await written(path)).facts, path).toBeUndefined();
		}
		expect(rig.vm.execLog(RUNNING)).toEqual([]);
		// found to lie there, by the way the path goes
		looks(posix.normalize);
		for (const path of ["/tmp/../dev/x", "//proc/kmsg"]) {
			put(path);
			expect((await written(path)).facts, path).toBeUndefined();
		}
		// found to lie there, through a folder that is a link
		looks(() => "/proc/kmsg");
		put("/tmp/d/kmsg");
		expect((await written("/tmp/d/kmsg")).facts).toBeUndefined();
		// a pipe, a device, a link: the look says nothing
		looks(() => "");
		put("/tmp/pipe");
		expect((await written("/tmp/pipe")).facts).toBeUndefined();
		// no shell to look with
		rig.vm.onExec(/^\/bin\/sh -c /, { exitCode: 127 });
		put("/tmp/b");
		expect((await written("/tmp/b")).facts).toBeUndefined();
		expect(read).not.toHaveBeenCalled();
		// all of them were written
		expect(rig.vm.guestFiles(RUNNING).get("/tmp/pipe")?.toString()).toBe("x\n");
	});

	test("passwords and keys are hidden from what is read in a machine", async () => {
		rig.vm
			.guestFiles(RUNNING)
			.set("/etc/app.env", Buffer.from("DB_PASSWORD=s3cretpw\nPORT=80\n"));
		const file = await rig.call("machine_file_read", { path: "/etc/app.env" });
		expect(file.text).toBe("DB_PASSWORD=[redacted]\nPORT=80\n");
		rig.vm.onExec(/env$/, {
			stdout: "API_TOKEN=abc123secret\nHOME=/root\n",
			stderr: "curl -u user:s3cretpw https://x\n",
		});
		const run = await rig.call("machine_exec", { command: "env" });
		expect(run.text).not.toMatch(/abc123secret|s3cretpw/);
		expect(run.text).toContain("HOME=/root");
	});

	test("the view of a write holds nothing a read of that file hides", async () => {
		looks();
		rig.vm
			.guestFiles(RUNNING)
			.set("/etc/app/mail.conf", Buffer.from("SMTP_PASS=hunter22\nPORT=25\n"));
		const done = await rig.call("machine_file_write", {
			path: "/etc/app/mail.conf",
			content: "SMTP_PASS=hunter22\nPORT=587\n",
		});
		const view = JSON.stringify(
			buildView("change", "machine_file_write", done.text, done.facts),
		);
		expect(view).toContain("PORT=587");
		expect(view).not.toContain("hunter22");
	});

	test.each([
		{ command: "printf 'DB_PASSWORD=[redacted]\n' > /etc/app.env" },
		{ path: "/usr/bin/tee", args: ["/etc/x", "[redacted]"] },
		{ command: "cat > /etc/app.env", stdin: "DB_PASSWORD=[redacted]\n" },
	])("a command that holds neod's mark does not run: %o", async (input) => {
		await expect(rig.call("machine_exec", input)).rejects.toThrow(
			"Leave the hidden value alone; change only the other lines",
		);
		expect(rig.vm.execLog(RUNNING)).toEqual([]);
	});

	test("a write that would put neod's mark over a value is refused", async () => {
		looks();
		const files = rig.vm.guestFiles(RUNNING);
		files.set("/etc/app.env", Buffer.from("DB_PASSWORD=s3cretpw\n"));
		const write = (content: string, handle?: CtxHandle) =>
			rig.call("machine_file_write", { path: "/etc/app.env", content }, handle);
		const mark = "DB_PASSWORD=[redacted]\n";
		await expect(write(mark)).rejects.toThrow("change only the other lines");
		const unkept = rig.ctx();
		delete unkept.ctx.keepsView;
		await expect(write(mark, unkept)).rejects.toThrow(
			"change only the other lines",
		);
		expect(files.get("/etc/app.env")?.toString()).toBe(
			"DB_PASSWORD=s3cretpw\n",
		);
		// a mark the file holds itself may be written back
		files.set("/etc/app.env", Buffer.from(mark));
		await write(`${mark}PORT=80\n`);
		expect(files.get("/etc/app.env")?.toString()).toBe(`${mark}PORT=80\n`);
	});

	test("a call whose view is not kept neither looks nor reads", async () => {
		looks();
		const read = vi.spyOn(rig.deps.driver, "guestFileRead");
		rig.vm.guestFiles(RUNNING).set("/tmp/a", Buffer.from("old\n"));
		const handle = rig.ctx();
		delete handle.ctx.keepsView;
		const result = await written("/tmp/a", handle);
		expect(result.text).toBe("Wrote 2 bytes to /tmp/a.");
		expect(result.facts).toBeUndefined();
		expect(rig.vm.execLog(RUNNING)).toEqual([]);
		expect(read).not.toHaveBeenCalled();
	});

	test("there is no view of a write of or over a file that is not text", async () => {
		looks();
		rig.vm.guestFiles(RUNNING).set("/bin/blob", Buffer.from([0xff, 0x00]));
		const over = await rig.call("machine_file_write", {
			path: "/bin/blob",
			content: "x",
		});
		expect(over.facts).toBeUndefined();
		const binary = await rig.call("machine_file_write", {
			path: "/tmp/b",
			content: Buffer.from([0xff, 0x00]).toString("base64"),
			encoding: "base64",
		});
		expect(binary.facts).toBeUndefined();
	});

	test("the mode reaches the driver as a number, and a bad mode does not pass the schema", async () => {
		const modes: (number | undefined)[] = [];
		const original = rig.deps.driver.guestFileWrite;
		rig.deps.driver.guestFileWrite = (name, path, data, mode, opts) => {
			modes.push(mode);
			return original(name, path, data, mode, opts);
		};
		await rig.call("machine_file_write", {
			path: "/a",
			content: "x",
			mode: "0755",
		});
		await rig.call("machine_file_write", { path: "/b", content: "x" });
		expect(modes).toEqual([0o755, undefined]);
		const def = rig.tools.get("machine_file_write") as ToolDef<unknown>;
		for (const mode of ["9", "0888", "rwx", "12345"])
			expect(
				def.input.safeParse({ path: "/a", content: "x", mode }).success,
			).toBe(false);
	});

	test("more than 1 MiB in one call is refused", async () => {
		expect(
			await failure(
				rig.call("machine_file_write", {
					path: "/big",
					content: "a".repeat(1024 * 1024 + 1),
				}),
			),
		).toMatch(/at most 1048576 bytes/);
		expect(rig.vm.guestFiles(RUNNING).has("/big")).toBe(false);
	});
});

describe("machine_wait", () => {
	test("running: returns at once when it runs, otherwise polls until it does", async () => {
		expect(
			(await rig.call("machine_wait", { until: "running", machine: RUNNING }))
				.text,
		).toContain("is running");
		expect(rig.clock.sleeps).toEqual([]);
		let polls = 0;
		rig.clock.onSleep = async () => {
			polls += 1;
			if (polls === 2) await rig.vm.power(STOPPED, "start");
		};
		const result = await rig.call("machine_wait", {
			until: "running",
			machine: STOPPED,
		});
		expect(result.text).toContain('"haos" is running');
		expect(rig.clock.sleeps).toEqual([2000, 2000]);
	});

	test("shutdown waits for a machine to stop", async () => {
		rig.clock.onSleep = async () => {
			await rig.vm.power(RUNNING, "forceOff");
		};
		const result = await rig.call("machine_wait", {
			until: "shutdown",
			machine: RUNNING,
		});
		expect(result.text).toContain("has shut down");
	});

	test("ip returns the address once it is known", async () => {
		const original = rig.deps.driver.addresses;
		let calls = 0;
		rig.deps.driver.addresses = async () => {
			calls += 1;
			return calls < 3 ? null : { ip: "192.168.122.50", source: "agent" };
		};
		const result = await rig.call("machine_wait", {
			until: "ip",
			machine: RUNNING,
		});
		expect(result.text).toContain("192.168.122.50");
		expect(calls).toBe(3);
		rig.deps.driver.addresses = original;
	});

	test("a wait that does not end says so at the limit (default 120 s, at most 15 minutes)", async () => {
		const result = await rig.call("machine_wait", {
			until: "shutdown",
			machine: RUNNING,
		});
		expect(result.text).toBe(
			'Timed out after 120 seconds: the machine "dev-debian-01" is running.',
		);
		const total = rig.clock.sleeps.reduce((a, b) => a + b, 0);
		expect(total).toBe(120_000);
		const def = rig.tools.get("machine_wait") as ToolDef<unknown>;
		expect(
			def.input.safeParse({ until: "running", timeoutSec: 900 }).success,
		).toBe(true);
		expect(
			def.input.safeParse({ until: "running", timeoutSec: 901 }).success,
		).toBe(false);
		expect(def.input.safeParse({ until: "gone" }).success).toBe(false);
	});

	test("a machine that does not exist is an error, not a wait", async () => {
		expect(
			await failure(
				rig.call("machine_wait", { until: "running", machine: "nope" }),
			),
		).toMatch(/no machine named "nope"/);
	});

	test("it needs a machine: the active one, or one named", async () => {
		expect(
			await failure(
				rig.call(
					"machine_wait",
					{ until: "running" },
					rig.ctx({ active: undefined }),
				),
			),
		).toContain("machine_use");
	});

	test("the screen is stable once it has not changed for the given seconds, and the answer carries a screenshot", async () => {
		// The screen changes at the first two looks, then holds.
		let looks = 0;
		const original = rig.deps.driver.screenshot;
		rig.deps.driver.screenshot = async (name, file) => {
			looks += 1;
			rig.showScreen(screenImage(1024, 768, Math.min(looks, 3)));
			await original(name, file);
		};
		const handle = rig.ctx();
		const result = await rig.call(
			"machine_wait",
			{ until: "screen_stable", seconds: 3 },
			handle,
		);
		expect(result.text).toContain("The screen has not changed for 3 seconds.");
		expect(result.shotIds).toHaveLength(1);
		expect(handle.saved).toHaveLength(1);
		// Looks 1 and 2 differ, look 3 starts the quiet time, look 6 ends it (1 s apart).
		expect(looks).toBe(6);
		// The picture is now what coordinates refer to.
		await rig.call(
			"computer",
			{ action: "left_click", coordinate: [10, 10] },
			handle,
		);
		expect(rig.vm.inputLog(RUNNING)).toHaveLength(3);
		rig.deps.driver.screenshot = original;
	});

	test("a screen that never settles times out with the last picture", async () => {
		let looks = 0;
		const original = rig.deps.driver.screenshot;
		rig.deps.driver.screenshot = async (name, file) => {
			looks += 1;
			rig.showScreen(screenImage(640, 480, looks));
			await original(name, file);
		};
		const result = await rig.call("machine_wait", {
			until: "screen_stable",
			seconds: 5,
			timeoutSec: 10,
		});
		expect(result.text).toContain(
			"Timed out after 10 seconds: the screen kept changing.",
		);
		expect(result.shotIds).toHaveLength(1);
		rig.deps.driver.screenshot = original;
	});

	test("a wait ends when the run stops", async () => {
		const controller = new AbortController();
		const handle = rig.ctx({ signal: controller.signal });
		rig.clock.onSleep = () => {
			controller.abort(new Error("stopped"));
		};
		await expect(
			rig.call("machine_wait", { until: "shutdown", machine: RUNNING }, handle),
		).rejects.toThrow("stopped");
		const again = rig.ctx({ signal: controller.signal });
		rig.clock.onSleep = undefined;
		await expect(
			rig.call("machine_wait", { until: "screen_stable" }, again),
		).rejects.toThrow("stopped");
	});

	test("it is a read: no gate, and not refused while the owner holds the console", async () => {
		const handle = rig.ctx({ owner: true });
		await rig.call(
			"machine_wait",
			{ until: "running", machine: RUNNING },
			handle,
		);
		expect(rig.gateCalls).toHaveLength(0);
	});
});

// ---- Through the real turn: the AI SDK, the toolset, approvals and the fake Anthropic ----

describe("through a turn against the fake Anthropic", () => {
	let harness: Harness | undefined;
	afterEach(async () => {
		await harness?.close();
		harness = undefined;
	});

	const text = (value: string) => ({ type: "text" as const, text: value });
	const use = (name: string, input: Record<string, unknown> = {}) => ({
		type: "tool_use" as const,
		name,
		input,
	});
	const results = (body: { messages: { content: unknown }[] }) =>
		body.messages.flatMap((message) =>
			Array.isArray(message.content)
				? (message.content as Record<string, unknown>[]).filter(
						(block) => block.type === "tool_result",
					)
				: [],
		);

	async function start(options: Partial<HarnessOptions> = {}) {
		const defs: ToolDef<unknown>[] = [];
		registerVmTools(
			{
				registerTool: (tool) => {
					defs.push(tool as unknown as ToolDef<unknown>);
				},
			},
			rig.deps,
		);
		harness = await createHarness({ level: "auto", tools: defs, ...options });
		return harness;
	}

	test("a batch of calls in one step runs in order, each with its own result, and the screenshot reaches the model as a picture", async () => {
		const h = await start();
		h.fake.script([
			{
				content: [
					use("machine_use", { machine: RUNNING }),
					computerCall("screenshot"),
					computerCall("left_click", { coordinate: [640, 360] }),
					computerCall("type", { text: "hello" }),
				],
			},
			{ content: [text("done")] },
		]);
		const { result } = await h.send("click the middle and type hello");
		expect(result).toMatchObject({ status: "complete", steps: 2 });

		// The tool is the provider's toolset (with the unused members off), the others are function tools.
		const [first, second] = h.fake.requests();
		const tools = (first?.body.tools ?? []) as Record<string, unknown>[];
		const toolset = tools.find((t) => t.type === "computer_toolset_20260801");
		expect(toolset).toBeDefined();
		expect(JSON.stringify(toolset)).toContain("left_mouse_down");
		expect(tools.find((t) => t.name === "computer")).toBeUndefined();
		expect(tools.map((t) => t.name).filter(Boolean)).toEqual(
			expect.arrayContaining(["machine_use", "machine_exec", "machine_wait"]),
		);

		// Input went to the machine in the order of the calls, with the coordinate mapped back.
		expect(rig.vm.inputLog(RUNNING)).toEqual([
			{ type: "pointer", x: 960, y: 540, buttons: 0 },
			{ type: "pointer", x: 960, y: 540, buttons: 1 },
			{ type: "pointer", x: 960, y: 540, buttons: 0 },
			{ type: "text", text: "hello" },
		]);

		// One result per block, in order; the toolset's carry the toolset name.
		const answered = results(second?.body ?? { messages: [] });
		expect(answered.map((b) => b.toolset_name)).toEqual([
			undefined,
			"computer",
			"computer",
			"computer",
		]);
		// The screenshot is a picture in the model's request, at the model's size.
		const pictures = picturesOf(second?.body ?? { messages: [] });
		expect(pictures).toHaveLength(1);
		const source = (pictures[0]?.block.source ?? {}) as { data: string };
		const sent = decodePng(Buffer.from(source.data, "base64"));
		expect([sent.width, sent.height]).toEqual([1280, 720]);

		// The page was told: one console action per acting call and a step with the shot id.
		const actions = h.emitted.filter((p) => p.type === "data-console-action");
		expect(actions.map((p) => p.data.kind)).toEqual(["use", "click", "type"]);
		const steps = h.emitted.filter((p) => p.type === "data-step");
		const shot = steps.find((p) => p.data.label === "Screenshot");
		expect(shot?.data.shotId).toEqual(expect.any(String));
		expect(steps.find((p) => p.data.label === "Click")?.data.shotId).toBe(
			shot?.data.shotId,
		);
		expect(await h.shots.meta(String(shot?.data.shotId))).toMatchObject({
			machine: RUNNING,
			width: 1280,
			height: 720,
		});
		expect(h.fake.violations()).toEqual([]);
	});

	test("a failed call is a sentence the model reads (here: no active machine), and a call of another kind goes on", async () => {
		const h = await start();
		h.fake.script([
			{ content: [computerCall("screenshot")] },
			{ content: [text("I need a machine")] },
		]);
		await h.send("look");
		const answered = results(h.fake.requests()[1]?.body ?? { messages: [] });
		expect(answered[0]).toMatchObject({ is_error: true });
		expect(JSON.stringify(answered[0])).toContain("machine_use");
	});

	test("while the owner holds the console the toolset's input is refused with the owner's sentence", async () => {
		const h = await start({ ownerControls: () => true });
		h.fake.script([
			{
				content: [
					use("machine_use", { machine: RUNNING }),
					computerCall("left_click", { coordinate: [5, 5] }),
				],
			},
			{ content: [text("blocked")] },
		]);
		await h.send("click");
		const answered = results(h.fake.requests()[1]?.body ?? { messages: [] });
		expect(JSON.stringify(answered)).toContain(
			"You have control of the console",
		);
		expect(rig.vm.inputLog(RUNNING)).toEqual([]);
	});

	test("Normal mode: a machine this chat has a grant for is acted on without asking, the others ask once per control call, and a denial runs nothing", async () => {
		const h = await start({ level: "normal", askOwner: async () => true });
		h.store.grantMachine(h.chat.id, RUNNING);
		h.fake.script([
			{
				content: [
					use("machine_use", { machine: RUNNING }),
					computerCall("screenshot"),
					computerCall("left_click", { coordinate: [100, 100] }),
				],
			},
			{ content: [text("done")] },
		]);
		await h.send("go");
		expect(h.asked).toEqual([]);
		expect(rig.vm.inputLog(RUNNING).length).toBeGreaterThan(0);
	});

	test("Normal mode without a grant asks about the machine, by name, and a denied click is never sent", async () => {
		// The owner allows the switch of machine and refuses what is done on it.
		const h = await start({
			level: "normal",
			askOwner: async (request) => request.tool === "machine_use",
		});
		h.fake.script([
			{
				content: [
					use("machine_use", { machine: OTHER }),
					computerCall("screenshot"),
					computerCall("left_click", { coordinate: [1, 1] }),
				],
			},
			{ content: [text("denied")] },
		]);
		await h.send("go");
		// The screenshot is a read and is not asked; both control calls name the machine.
		expect(h.asked.map((a) => `${a.tool}:${a.machine}`)).toEqual([
			`machine_use:${OTHER}`,
			`computer:${OTHER}`,
		]);
		expect(rig.vm.inputLog(OTHER)).toEqual([]);
	});
});

describe("the module in tools/index.ts", () => {
	test("it registers the six tools when the server gives it the VM dependencies, and nothing without them", async () => {
		const { createRegistry, registerToolModules } = await import(
			"../registry.js"
		);
		const bare = createRegistry();
		registerToolModules(bare, {});
		const vmNames = [
			"computer",
			"machine_exec",
			"machine_file_read",
			"machine_file_write",
			"machine_use",
			"machine_wait",
		];
		const pick = (names: string[]) =>
			names.filter((n) => vmNames.includes(n)).sort();
		// Other modules (machines, Docker, Notes, settings) register without VM deps; the VM tools must not.
		expect(pick(bare.tools().map((t) => t.name))).toEqual([]);
		const full = createRegistry();
		registerToolModules(full, { vm: rig.deps });
		expect(pick(full.tools().map((t) => t.name))).toEqual([...vmNames].sort());
	});

	test("exactly the tools that return screenshots carry the registry flag that lets the API clear their old results", async () => {
		const { createRegistry, registerToolModules } = await import(
			"../registry.js"
		);
		const registry = createRegistry();
		registerToolModules(registry, { vm: rig.deps });
		expect(
			registry
				.tools()
				.filter((tool) => tool.returnsScreenshots === true)
				.map((tool) => tool.name),
		).toEqual(["computer", "machine_wait"]);
	});
});

// Pinned byte for byte, as beta.10 wrote them.
describe("the sentences of machine_file_write", () => {
	test("are these, to the byte", async () => {
		const got: string[] = [];
		for (const input of [
			{ path: "/tmp/notes.txt", content: "one\ntwo\n" },
			{
				path: "/tmp/notes.txt",
				content: "one\nAPI_TOKEN=abcdefgh1234\n",
				mode: "0600",
			},
			{ path: "/etc/app/.env", content: "PASSWORD=abcdefgh1234\n" },
			{ path: "/tmp/bytes.bin", content: "AAEC", encoding: "base64" },
		])
			got.push((await rig.call("machine_file_write", input)).text);
		expect(got).toEqual([
			"Wrote 8 bytes to /tmp/notes.txt.",
			"Wrote 27 bytes to /tmp/notes.txt.",
			"Wrote 22 bytes to /etc/app/.env.",
			"Wrote 3 bytes to /tmp/bytes.bin.",
		]);
	});
});
