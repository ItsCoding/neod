import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { anthropic } from "@ai-sdk/anthropic";
import type { VmDriver } from "@neo/host";
import { DomainName, type InputEvent, NeoError } from "@neo/shared";
import type { Tool } from "ai";
import { z } from "zod";
import {
	crop,
	decodePng,
	downscale,
	encodePng,
	PREFERRED_LONG_EDGE,
	scaleFor,
	toSource,
} from "../image.js";
import {
	type MachineRun,
	type ToolCtx,
	ToolFailure,
	type ToolModule,
	type ToolRegistry,
	type ToolResult,
} from "../registry.js";
import { assertNothingMasked, MASK } from "./docker.js";
import { changeFacts } from "./files.js";
import { assertNoMark, hidden } from "./hidden.js";

// The VM tools (spec 5 and 6, milestone A5): `machine_use` names the machine the run acts on, `computer` is the Anthropic
// computer toolset on it (screenshots, pointer, keyboard), `machine_exec` and the two file tools go through the guest agent,
// and `machine_wait` waits for a state or a quiet screen. Pictures go through `image.ts`; input and the guest agent through
// the `VmDriver` (A4). The approval, the audit of the call, Stop and the three-newest-screenshots rule belong to the turn
// (A1): this file only says what a call is (its risk, its machine) and does it.

// ---- Numbers ----

/** Screenshots of one machine are at least this far apart (spec 6; the Overview thumbnail's 2 s window does not apply). */
export const MIN_CAPTURE_GAP_MS = 300;
/** A capture is not read above this size (a framebuffer as PNG is some hundreds of KiB). */
const MAX_SCREEN_BYTES = 32 * 1024 * 1024;
/** `type`: the most characters one call types (about 40 characters a second). */
const MAX_TYPED_CHARS = 2000;
const MAX_REPEAT = 100;
const MAX_SCROLL = 100;
/** `wait` of the toolset and the pause a drag makes: seconds. */
const MAX_WAIT_SECONDS = 30;
const DEFAULT_WAIT_SECONDS = 2;
/** The steps a drag moves through between its start and its end. */
const DRAG_STEPS = 4;
/** Guest commands: the time limit (seconds) and the output that comes back (bytes per stream). */
const EXEC_DEFAULT_SECONDS = 60;
const EXEC_MAX_SECONDS = 600;
const EXEC_MAX_OUTPUT_BYTES = 16 * 1024;
/** Guest files: what a read returns by default and at most, and the most a write takes (bytes). */
const READ_DEFAULT_BYTES = 64 * 1024;

/** Bytes as text, or undefined where they are not UTF-8. */
function textOf(bytes: Uint8Array): string | undefined {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return undefined;
	}
}
const READ_MAX_BYTES = 256 * 1024;
const WRITE_MAX_BYTES = 1024 * 1024;
/**
 * The look before a compare: the real path of a regular file, "new" where nothing is, and nothing for anything else (a
 * link, a pipe, a device, a folder). The path is `$1`, never part of the script.
 */
const LOOK =
	'if [ -f "$1" ] && [ ! -L "$1" ]; then readlink -f -- "$1"; elif [ ! -e "$1" ] && [ ! -L "$1" ]; then echo new; fi';
/** How long the look and the read before a write may take together. */
const LOOK_MS = 5_000;
/** The folders whose "files" are the kernel: never read. */
const KERNEL = /^\/(?:dev|proc|sys)(?:\/|$)/;
/** `machine_wait`: the longest wait (spec 5: 15 minutes) and how often each kind of state is looked at. */
const WAIT_DEFAULT_SECONDS = 120;
const WAIT_MAX_SECONDS = 15 * 60;
const STATE_POLL_MS = 2000;
const SCREEN_POLL_MS = 1000;
const STABLE_DEFAULT_SECONDS = 5;
const STABLE_MAX_SECONDS = 300;

// The RFB button mask.
const LEFT = 1;
const MIDDLE = 2;
const RIGHT = 4;

// ---- What the model reads when a rail refuses ----

const OWNER_CONTROLS =
	"You have control of the console. The Assistant cannot click, type or run anything in the machine until you hand the console back.";
const NO_ACTIVE_MACHINE =
	"No machine is active in this turn. Call machine_use with the machine's name first (the active machine is reset at the start of every turn), then try again.";
const NEED_SCREENSHOT =
	"Take a screenshot first: coordinates are pixels of the latest screenshot of this machine.";

// ---- Dependencies ----

/** The time the tools use (a test gives its own: `sleep` ends early when `signal` fires, by rejecting). */
export interface VmClock {
	now(): number;
	sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

const realClock: VmClock = {
	now: () => Date.now(),
	sleep: (ms, signal) =>
		new Promise<void>((resolve, reject) => {
			if (signal?.aborted) return reject(signal.reason);
			const timer = setTimeout(() => {
				signal?.removeEventListener("abort", onAbort);
				resolve();
			}, ms);
			const onAbort = () => {
				clearTimeout(timer);
				reject(signal?.reason);
			};
			signal?.addEventListener("abort", onAbort, { once: true });
		}),
};

/**
 * A2's `shellGate`: the terminal's transport rule and a signed-in session (a refusal is audited there; an old login
 * makes the run wait for sign-in). It throws `NeoError("FORBIDDEN")` when the call may not go on.
 */
export type ShellGate = (ctx: ToolCtx, app: "shells") => Promise<void>;

export interface VmToolDeps {
	driver: Pick<
		VmDriver,
		| "get"
		| "addresses"
		| "screenshot"
		| "screenSize"
		| "input"
		| "guestExec"
		| "guestFileRead"
		| "guestFileWrite"
	>;
	/** Every call that types, clicks, runs a command or writes a file goes through this first (spec 7, rule 2). */
	shellGate: ShellGate;
	clock?: VmClock;
	/** Where a capture is written for a moment (a private directory is made inside it). Defaults to the temporary directory. */
	dir?: string;
}

// ---- Small helpers ----

/** An error the model may read: a `NeoError`'s message is written for the owner; anything else is not, and stays "The tool failed.". */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (error) {
		if (error instanceof NeoError) throw new ToolFailure(error.message);
		throw error;
	}
}

/** Text from the model or the guest as one short line for the page: control characters gone, cut with an ellipsis. */
function oneLine(text: string, max: number): string {
	const clean = text.replace(/\p{Cc}+/gu, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

const sha256 = (bytes: Buffer): string =>
	createHash("sha256").update(bytes).digest("hex");

/** What was last shown to the model of one machine: the size of the screen, the size of the picture, and how to map back. */
interface ShotState {
	chatId: string;
	source: { width: number; height: number };
	model: { width: number; height: number };
	/** Model pixels per source pixel. */
	factor: number;
	shotId: string;
}

type Point = [number, number];

// ---- The tools ----

const ComputerInput = z.looseObject({
	action: z.string().min(1).max(40),
	coordinate: z.tuple([z.number(), z.number()]).optional(),
	start_coordinate: z.tuple([z.number(), z.number()]).optional(),
	region: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
	text: z.string().max(10_000).optional(),
	duration: z.number().optional(),
	repeat: z.number().optional(),
	scroll_amount: z.number().optional(),
	scroll_direction: z.enum(["up", "down", "left", "right"]).optional(),
});
type ComputerInput = z.infer<typeof ComputerInput>;

/** The actions that only look. Every other action (and any the model invents) is control. */
const LOOKING_ACTIONS = new Set(["screenshot", "zoom", "wait"]);
/** The actions that act and are offered (the toolset's other members are switched off in `configs`). */
const ACTING_ACTIONS = new Set([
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
]);

const UseInput = z.object({ machine: DomainName });
type UseInput = z.infer<typeof UseInput>;

const target = DomainName.optional().describe(
	"The machine; the active machine (machine_use) when left out",
);

function machineChange(path: string, before: string, after: string) {
	const { change } = changeFacts(path, before, after);
	return {
		change: {
			...change,
			hide: (text: string) => hidden(change.hide(text), path),
		},
	};
}

const ExecInput = z
	.object({
		machine: target,
		command: z
			.string()
			.min(1)
			.max(8000)
			.optional()
			.describe(
				"A shell command line, run as /bin/sh -c (Linux guests). Or give path and args instead.",
			),
		path: z
			.string()
			.min(1)
			.max(1000)
			.optional()
			.describe("The program to run, without a shell (any guest)"),
		args: z.array(z.string().max(4000)).max(100).optional(),
		stdin: z.string().max(100_000).optional(),
		timeoutSec: z.number().int().min(1).max(EXEC_MAX_SECONDS).optional(),
	})
	.refine(
		(input) => (input.command === undefined) !== (input.path === undefined),
		{
			message: "Give either command or path",
		},
	);
type ExecInput = z.infer<typeof ExecInput>;

const FileReadInput = z.object({
	machine: target,
	path: z.string().min(1).max(4096),
	maxBytes: z.number().int().min(1).max(READ_MAX_BYTES).optional(),
});
type FileReadInput = z.infer<typeof FileReadInput>;

const FileWriteInput = z.object({
	machine: target,
	path: z.string().min(1).max(4096),
	content: z.string().max(2 * WRITE_MAX_BYTES),
	encoding: z.enum(["utf8", "base64"]).optional(),
	mode: z
		.string()
		.regex(/^[0-7]{3,4}$/)
		.optional()
		.describe("Octal permissions such as 0644 (Linux guests)"),
});
type FileWriteInput = z.infer<typeof FileWriteInput>;

const WaitInput = z.object({
	machine: target,
	until: z.enum(["running", "ip", "shutdown", "screen_stable"]),
	seconds: z
		.number()
		.int()
		.min(1)
		.max(STABLE_MAX_SECONDS)
		.optional()
		.describe("For screen_stable: how long the screen must stay unchanged"),
	timeoutSec: z.number().int().min(1).max(WAIT_MAX_SECONDS).optional(),
});
type WaitInput = z.infer<typeof WaitInput>;

/** Registers the VM tools on a registry. */
export function registerVmTools(
	registry: ToolRegistry,
	deps: VmToolDeps,
): void {
	const { driver } = deps;
	const clock = deps.clock ?? realClock;

	// The console state of the tools, per machine and per run.
	const shots = new Map<string, ShotState>();
	const lastCapture = new Map<string, number>();
	let steps = { runId: "", n: 0 };

	/** The number of the next step of this run (the pane and the shot store order by it). */
	const nextStep = (ctx: ToolCtx): number => {
		if (steps.runId !== ctx.runId) steps = { runId: ctx.runId, n: 0 };
		steps.n += 1;
		return steps.n;
	};

	// ---- Rails ----

	/** The machine a call acts on: the one it names, else the active one. */
	const machineOf = (ctx: ToolCtx, named: string | undefined): string => {
		const name = named ?? ctx.machines.active();
		if (name === undefined) throw new ToolFailure(NO_ACTIVE_MACHINE);
		return name;
	};

	const requireRunning = async (name: string): Promise<void> => {
		const machine = await driver.get(name);
		if (!machine) throw new ToolFailure(`There is no machine named "${name}".`);
		if (machine.state !== "running")
			throw new ToolFailure(
				`The machine "${name}" is not running (it is ${machine.state}). Start it first.`,
			);
	};

	/** Refused while the owner holds the console (spec 4 and 6). */
	const requireNotOwner = (ctx: ToolCtx): void => {
		if (ctx.ownerControls()) throw new ToolFailure(OWNER_CONTROLS);
	};

	/**
	 * The rails of a call that acts (types, clicks, runs, writes): the owner does not hold the console, the machine runs, and the
	 * terminal's rules (`shellGate`) hold. The gate may wait for a sign-in, so the owner is asked about again after it.
	 */
	const beforeActing = async (ctx: ToolCtx, name: string): Promise<void> => {
		requireNotOwner(ctx);
		await requireRunning(name);
		await deps.shellGate(ctx, "shells");
		requireNotOwner(ctx);
		ctx.signal.throwIfAborted();
	};

	// ---- Pictures ----

	/** The raw PNG of the machine's screen, at least 300 ms after the last one of that machine. */
	const grab = async (ctx: ToolCtx, name: string): Promise<Buffer> => {
		const gap =
			(lastCapture.get(name) ?? Number.NEGATIVE_INFINITY) +
			MIN_CAPTURE_GAP_MS -
			clock.now();
		if (gap > 0) await clock.sleep(gap, ctx.signal);
		ctx.signal.throwIfAborted();
		const dir = await mkdtemp(join(deps.dir ?? tmpdir(), "neo-asst-shot-"));
		try {
			const file = join(dir, "screen.png");
			await driver.screenshot(name, file, { signal: ctx.signal });
			const bytes = await readFile(file);
			if (bytes.length > MAX_SCREEN_BYTES)
				throw new ToolFailure("The screen could not be captured");
			return bytes;
		} finally {
			lastCapture.set(name, clock.now());
			await rm(dir, { recursive: true, force: true });
		}
	};

	/**
	 * Shows a capture to the model: cut to the model's size, stored as a shot, and remembered as the picture coordinates refer to.
	 * Returns what the model is told and the shot.
	 */
	const present = async (
		ctx: ToolCtx,
		name: string,
		bytes: Buffer,
	): Promise<{ text: string; id: string; stepNo: number }> => {
		const source = decodePng(bytes);
		const scale = scaleFor(source.width, source.height, PREFERRED_LONG_EDGE);
		const png =
			scale.factor === 1
				? bytes
				: encodePng(downscale(source, scale.width, scale.height));
		const stepNo = nextStep(ctx);
		const { id } = await ctx.shots.save(png, { machine: name, stepNo });
		shots.set(name, {
			chatId: ctx.chatId,
			source: { width: source.width, height: source.height },
			model: { width: scale.width, height: scale.height },
			factor: scale.factor,
			shotId: id,
		});
		const scaled =
			scale.factor === 1
				? ""
				: ` The screen is ${source.width} x ${source.height} pixels; the picture is scaled down to fit.`;
		return {
			id,
			stepNo,
			text: `Screenshot of "${name}", ${scale.width} x ${scale.height} pixels. Coordinates you give are pixels of this picture.${scaled}`,
		};
	};

	/** What coordinates refer to for this machine and chat: the latest screenshot taken, and still the screen's size. */
	const shotFor = async (ctx: ToolCtx, name: string): Promise<ShotState> => {
		const state = shots.get(name);
		if (!state || state.chatId !== ctx.chatId)
			throw new ToolFailure(NEED_SCREENSHOT);
		const size = await driver.screenSize(name);
		if (
			size.width !== state.source.width ||
			size.height !== state.source.height
		)
			throw new ToolFailure(
				`The screen size changed (it is now ${size.width} x ${size.height} pixels). Take a new screenshot first.`,
			);
		return state;
	};

	/** A point of the latest screenshot as a point of the screen. */
	const toScreen = (
		state: ShotState,
		point: Point | undefined,
		what: string,
	) => {
		if (!point) throw new ToolFailure(`${what} needs a coordinate.`);
		const [rawX, rawY] = point;
		if (!Number.isFinite(rawX) || !Number.isFinite(rawY))
			throw new ToolFailure(`${what}: the coordinate is not a number.`);
		const x = Math.round(rawX);
		const y = Math.round(rawY);
		if (x < 0 || y < 0 || x >= state.model.width || y >= state.model.height)
			throw new ToolFailure(
				`${what}: (${x}, ${y}) is outside the screenshot, which is ${state.model.width} x ${state.model.height} pixels.`,
			);
		return {
			model: { x, y },
			screen: toSource({ x, y }, state.factor, state.source),
		};
	};

	// ---- What the page is told ----

	/** An acting call tells the console pane what was done (`data-console-action`) and the step card where (`data-step`). */
	const announce = (
		ctx: ToolCtx,
		name: string,
		kind: string,
		label: string,
		at: { x: number; y: number } | null,
		stepNo: number,
	): void => {
		ctx.emit({
			type: "data-console-action",
			data: {
				machine: name,
				kind,
				x: at?.x ?? null,
				y: at?.y ?? null,
				label,
				at: clock.now(),
			},
		});
		const state = shots.get(name);
		ctx.emit({
			type: "data-step",
			data: {
				stepNo,
				machine: name,
				shotId: state?.chatId === ctx.chatId ? state.shotId : null,
				x: at?.x ?? null,
				y: at?.y ?? null,
				label,
			},
		});
	};

	/** Sends events to the machine and tells the page. The coordinates in `at` are those of the screenshot the model used. */
	const send = async (
		ctx: ToolCtx,
		name: string,
		events: InputEvent[],
		kind: string,
		label: string,
		at: { x: number; y: number } | null,
	): Promise<void> => {
		requireNotOwner(ctx);
		await driver.input(name, events, { signal: ctx.signal });
		announce(ctx, name, kind, label, at, nextStep(ctx));
	};

	// ---- machine_use ----

	registry.registerTool<UseInput>({
		name: "machine_use",
		shows: "pairs",
		// Not a router call: the policy is judged here (`ToolDef.policy`). Shells are a change even to look at (the console screenshot is).
		policy: { app: "shells", kind: "view" },
		description:
			"Choose the machine the computer tool acts on. The choice lasts for this turn only: call it again at the start of every turn that uses the computer tool.",
		risk: "control",
		input: UseInput,
		machine: (input) => input.machine,
		execute: (input, ctx) =>
			guarded(async () => {
				requireNotOwner(ctx);
				await requireRunning(input.machine);
				ctx.machines.setActive(input.machine);
				announce(
					ctx,
					input.machine,
					"use",
					`Use ${oneLine(input.machine, 60)}`,
					null,
					nextStep(ctx),
				);
				return {
					text: `The active machine is now "${input.machine}". Take a screenshot to see its screen.`,
				};
			}),
	});

	// ---- computer ----

	const pointerAt = (
		at: { x: number; y: number },
		buttons: number,
	): InputEvent => ({ type: "pointer", x: at.x, y: at.y, buttons });

	/** The modifier keys held during a click (`text` of the toolset's click actions, such as "shift" or "ctrl+shift"). */
	const modifiersOf = (text: string | undefined): string[] => {
		const keys = (text ?? "")
			.split("+")
			.map((key) => key.trim())
			.filter((key) => key.length > 0);
		if (keys.length > 4)
			throw new ToolFailure("A click can hold at most four keys.");
		return keys;
	};

	const clicks = (
		at: { x: number; y: number },
		button: number,
		times: number,
		modifiers: string[],
	): InputEvent[] => {
		const events: InputEvent[] = modifiers.map((key) => ({
			type: "key",
			key,
			down: true,
		}));
		events.push(pointerAt(at, 0));
		for (let i = 0; i < times; i++) {
			events.push(pointerAt(at, button), pointerAt(at, 0));
		}
		for (const key of [...modifiers].reverse())
			events.push({ type: "key", key, down: false });
		return events;
	};

	const CLICKS: Record<
		string,
		{ button: number; times: number; kind: string; label: string; done: string }
	> = {
		left_click: {
			button: LEFT,
			times: 1,
			kind: "click",
			label: "Click",
			done: "Clicked",
		},
		right_click: {
			button: RIGHT,
			times: 1,
			kind: "right_click",
			label: "Right-click",
			done: "Right-clicked",
		},
		middle_click: {
			button: MIDDLE,
			times: 1,
			kind: "middle_click",
			label: "Middle-click",
			done: "Middle-clicked",
		},
		double_click: {
			button: LEFT,
			times: 2,
			kind: "double_click",
			label: "Double-click",
			done: "Double-clicked",
		},
		triple_click: {
			button: LEFT,
			times: 3,
			kind: "triple_click",
			label: "Triple-click",
			done: "Triple-clicked",
		},
	};

	const computerRisk = (input: ComputerInput) =>
		LOOKING_ACTIONS.has(input.action)
			? ("read" as const)
			: ("control" as const);

	/** Counts of a key press: how often, within limits. */
	const repeatOf = (input: ComputerInput): number => {
		const n = input.repeat ?? 1;
		if (!Number.isInteger(n) || n < 1 || n > MAX_REPEAT)
			throw new ToolFailure(
				`repeat must be a whole number from 1 to ${MAX_REPEAT}.`,
			);
		return n;
	};

	const computer = async (
		input: ComputerInput,
		ctx: ToolCtx,
	): Promise<ToolResult> => {
		const action = input.action;
		if (!LOOKING_ACTIONS.has(action) && !ACTING_ACTIONS.has(action))
			throw new ToolFailure(
				`The computer action "${oneLine(action, 40)}" is not available.`,
			);
		if (action === "wait") {
			const seconds = input.duration ?? DEFAULT_WAIT_SECONDS;
			if (
				!Number.isFinite(seconds) ||
				seconds < 0 ||
				seconds > MAX_WAIT_SECONDS
			)
				throw new ToolFailure(
					`duration must be from 0 to ${MAX_WAIT_SECONDS} seconds.`,
				);
			await clock.sleep(seconds * 1000, ctx.signal);
			return { text: `Waited ${seconds} seconds.` };
		}
		if (action === "screenshot" || action === "zoom") {
			const name = machineOf(ctx, undefined);
			await requireRunning(name);
			if (action === "screenshot") {
				const shot = await present(ctx, name, await grab(ctx, name));
				ctx.emit({
					type: "data-step",
					data: {
						stepNo: shot.stepNo,
						machine: name,
						shotId: shot.id,
						x: null,
						y: null,
						label: "Screenshot",
					},
				});
				return { text: shot.text, shotIds: [shot.id] };
			}
			return zoom(input, ctx, name);
		}

		const name = machineOf(ctx, undefined);
		await beforeActing(ctx, name);
		switch (action) {
			case "left_click":
			case "right_click":
			case "middle_click":
			case "double_click":
			case "triple_click": {
				const spec = CLICKS[action] as (typeof CLICKS)[string];
				const state = await shotFor(ctx, name);
				const point = toScreen(state, input.coordinate, action);
				await send(
					ctx,
					name,
					clicks(
						point.screen,
						spec.button,
						spec.times,
						modifiersOf(input.text),
					),
					spec.kind,
					spec.label,
					point.model,
				);
				return {
					text: `${spec.done} at (${point.model.x}, ${point.model.y}).`,
				};
			}
			case "mouse_move": {
				const state = await shotFor(ctx, name);
				const point = toScreen(state, input.coordinate, action);
				await send(
					ctx,
					name,
					[pointerAt(point.screen, 0)],
					"move",
					"Move",
					point.model,
				);
				return {
					text: `Moved the pointer to (${point.model.x}, ${point.model.y}).`,
				};
			}
			case "left_click_drag": {
				const state = await shotFor(ctx, name);
				const from = toScreen(
					state,
					input.start_coordinate,
					"left_click_drag start",
				);
				const to = toScreen(state, input.coordinate, "left_click_drag");
				const events: InputEvent[] = [
					pointerAt(from.screen, 0),
					pointerAt(from.screen, LEFT),
				];
				for (let i = 1; i < DRAG_STEPS; i++) {
					events.push(
						pointerAt(
							{
								x: Math.round(
									from.screen.x +
										((to.screen.x - from.screen.x) * i) / DRAG_STEPS,
								),
								y: Math.round(
									from.screen.y +
										((to.screen.y - from.screen.y) * i) / DRAG_STEPS,
								),
							},
							LEFT,
						),
					);
				}
				events.push(pointerAt(to.screen, LEFT), pointerAt(to.screen, 0));
				await send(ctx, name, events, "drag", "Drag", to.model);
				return {
					text: `Dragged from (${from.model.x}, ${from.model.y}) to (${to.model.x}, ${to.model.y}).`,
				};
			}
			case "scroll": {
				const state = await shotFor(ctx, name);
				const point = toScreen(state, input.coordinate, action);
				const direction = input.scroll_direction;
				if (!direction)
					throw new ToolFailure(
						"scroll needs scroll_direction (up, down, left or right).",
					);
				const amount = input.scroll_amount ?? 3;
				if (!Number.isInteger(amount) || amount < 1 || amount > MAX_SCROLL)
					throw new ToolFailure(
						`scroll_amount must be a whole number from 1 to ${MAX_SCROLL}.`,
					);
				const dx =
					direction === "right" ? amount : direction === "left" ? -amount : 0;
				const dy =
					direction === "down" ? amount : direction === "up" ? -amount : 0;
				await send(
					ctx,
					name,
					[{ type: "scroll", x: point.screen.x, y: point.screen.y, dx, dy }],
					"scroll",
					`Scroll ${direction}`,
					point.model,
				);
				return {
					text: `Scrolled ${direction} by ${amount} at (${point.model.x}, ${point.model.y}).`,
				};
			}
			case "type": {
				const text = input.text;
				if (!text) throw new ToolFailure("type needs text.");
				if (text.length > MAX_TYPED_CHARS)
					throw new ToolFailure(
						`type takes at most ${MAX_TYPED_CHARS} characters per call; split the text.`,
					);
				await send(
					ctx,
					name,
					[{ type: "text", text }],
					"type",
					`Type ${text.length} ${text.length === 1 ? "character" : "characters"}`,
					null,
				);
				return {
					text: `Typed ${text.length} ${text.length === 1 ? "character" : "characters"}.`,
				};
			}
			case "key": {
				const keys = (input.text ?? "")
					.split(/\s+/)
					.filter((key) => key.length > 0);
				if (keys.length === 0)
					throw new ToolFailure(
						"key needs text: a key or a combination such as ctrl+s.",
					);
				const repeat = repeatOf(input);
				const events: InputEvent[] = [];
				for (let i = 0; i < repeat; i++)
					for (const key of keys) events.push({ type: "key", key });
				if (events.length > 2 * MAX_REPEAT)
					throw new ToolFailure("Too many key presses in one call.");
				await send(
					ctx,
					name,
					events,
					"key",
					`Press ${oneLine(keys.join(" "), 40)}`,
					null,
				);
				return {
					text: `Pressed ${oneLine(keys.join(" "), 80)}${repeat > 1 ? ` ${repeat} times` : ""}.`,
				};
			}
			default:
				throw new ToolFailure(
					`The computer action "${oneLine(action, 40)}" is not available.`,
				);
		}
	};

	const zoom = async (
		input: ComputerInput,
		ctx: ToolCtx,
		name: string,
	): Promise<ToolResult> => {
		const region = input.region;
		if (!region)
			throw new ToolFailure(
				"zoom needs region: [x1, y1, x2, y2] of the latest screenshot.",
			);
		const bytes = await grab(ctx, name);
		const source = decodePng(bytes);
		const state = shots.get(name);
		if (!state || state.chatId !== ctx.chatId)
			throw new ToolFailure(NEED_SCREENSHOT);
		if (
			source.width !== state.source.width ||
			source.height !== state.source.height
		)
			throw new ToolFailure(
				`The screen size changed (it is now ${source.width} x ${source.height} pixels). Take a new screenshot first.`,
			);
		const [x1, y1, x2, y2] = region.map((n) => Math.round(n)) as [
			number,
			number,
			number,
			number,
		];
		if (
			![x1, y1, x2, y2].every(Number.isFinite) ||
			x1 < 0 ||
			y1 < 0 ||
			x2 > state.model.width ||
			y2 > state.model.height ||
			x2 <= x1 ||
			y2 <= y1
		)
			throw new ToolFailure(
				`zoom: the region must lie inside the screenshot (${state.model.width} x ${state.model.height} pixels) and have an area.`,
			);
		const toScreenPixel = (value: number) => Math.round(value / state.factor);
		const left = Math.min(toScreenPixel(x1), source.width - 1);
		const top = Math.min(toScreenPixel(y1), source.height - 1);
		const part = crop(source, {
			x: left,
			y: top,
			width: Math.max(1, Math.min(toScreenPixel(x2), source.width) - left),
			height: Math.max(1, Math.min(toScreenPixel(y2), source.height) - top),
		});
		const scale = scaleFor(part.width, part.height);
		const png = encodePng(
			scale.factor === 1 ? part : downscale(part, scale.width, scale.height),
		);
		const stepNo = nextStep(ctx);
		const { id } = await ctx.shots.save(png, { machine: name, stepNo });
		// A zoom is not what coordinates refer to, so the pane is not told it is the screenshot of this step.
		ctx.emit({
			type: "data-step",
			data: {
				stepNo,
				machine: name,
				shotId: null,
				x: null,
				y: null,
				label: "Zoom",
			},
		});
		return {
			text: `Zoom into (${x1}, ${y1}) to (${x2}, ${y2}) at full resolution, ${scale.width} x ${scale.height} pixels. Coordinates for clicks still refer to the latest screenshot, not to this picture.`,
			shotIds: [id],
		};
	};

	registry.registerTool<ComputerInput>({
		name: "computer",
		shows: "none",
		policy: { app: "shells", kind: "change" },
		description:
			"Look at and control the active machine's screen: screenshot, zoom, clicks, drag, mouse_move, scroll, type, key, wait.",
		risk: computerRisk,
		returnsScreenshots: true,
		input: ComputerInput,
		// The toolset has no machine parameter: it acts on the machine `machine_use` set, which is what the approval and the
		// grant check must be told. Without this a call would never count as granted.
		machine: (_input, run: MachineRun) => run.active,
		// Anthropic's computer toolset (`computer_toolset_20260801`, GA, no beta header). Anthropic's model guides state that
		// Opus 5.6, Sonnet 5.6 and Haiku 5.5 accept computer use only through this toolset on the Claude API
		// (`computer_20251124` is refused with a 400 there), so all three models a chat may use get it (A5 report). `configs`
		// switches off the members the Assistant does not perform; zoom stays on.
		providerTool: (hooks) =>
			anthropic.tools.computerToolset_20260801({
				...hooks,
				configs: {
					cursor_position: { enabled: false },
					left_mouse_down: { enabled: false },
					left_mouse_up: { enabled: false },
					hold_key: { enabled: false },
				},
			}) as Tool,
		execute: (input, ctx) => guarded(() => computer(input, ctx)),
	});

	// ---- machine_exec and the files ----

	/**
	 * What the guest's file held before a write, for the view: "" for a new file, undefined with nothing to compare. Only a
	 * regular file is read, under its own name: the guest's shell looks first (`LOOK`), since opening a pipe waits for a
	 * writer and reading a device may take what it holds. The folders of the kernel are never read, also where a folder
	 * that is a link leads there. A guest without `/bin/sh` (Windows) has no view. The look and the read have their own
	 * short limit; the write that follows has its own. The path is given to the guest as it was asked for: the write takes
	 * it so too, and where a folder before ".." is a link, only the guest knows where it leads.
	 */
	const guestText = async (
		name: string,
		path: string,
		signal: AbortSignal,
	): Promise<string | undefined> => {
		if (!path.startsWith("/") || KERNEL.test(path)) return undefined;
		const limit = AbortSignal.any([signal, AbortSignal.timeout(LOOK_MS)]);
		try {
			const looked = await driver.guestExec(
				name,
				{
					path: "/bin/sh",
					args: ["-c", LOOK, "sh", path],
					timeoutMs: LOOK_MS,
					maxOutputBytes: 4096,
				},
				{ signal: limit },
			);
			if (looked.exitCode !== 0) return undefined;
			const real = looked.stdout.replace(/\n$/, "");
			if (real === "new") return "";
			if (!real.startsWith("/") || KERNEL.test(real)) return undefined;
			return textOf(
				await driver.guestFileRead(name, real, READ_DEFAULT_BYTES, {
					signal: limit,
				}),
			);
		} catch {
			// a stop still stops the call; anything else only leaves it without a view
			signal.throwIfAborted();
			return undefined;
		}
	};

	const stream = (label: string, text: string): string =>
		text.length > 0 ? `${label}:\n${hidden(text)}` : `${label}: (empty)`;

	registry.registerTool<ExecInput>({
		name: "machine_exec",
		shows: "command",
		policy: { app: "shells", kind: "change" },
		description:
			"Run a command in a machine through its guest agent (qemu-guest-agent). Give command (a shell line, /bin/sh -c) or path and args. Output is cut at 16 KiB per stream. A command that does not finish within timeoutSec keeps running; it is not stopped. If the agent is not running, use the screen instead.",
		risk: "control",
		input: ExecInput,
		machine: (input, run) => input.machine ?? run.active,
		execute: (input, ctx) =>
			guarded(async () => {
				assertNoMark(input.command, input.stdin, ...(input.args ?? []));
				const name = machineOf(ctx, input.machine);
				await beforeActing(ctx, name);
				const request =
					input.command !== undefined
						? { path: "/bin/sh", args: ["-c", input.command] }
						: { path: input.path as string, args: input.args ?? [] };
				const timeout = input.timeoutSec ?? EXEC_DEFAULT_SECONDS;
				const result = await driver.guestExec(
					name,
					{
						...request,
						...(input.stdin !== undefined && { stdin: input.stdin }),
						timeoutMs: timeout * 1000,
						maxOutputBytes: EXEC_MAX_OUTPUT_BYTES,
					},
					{ signal: ctx.signal },
				);
				announce(
					ctx,
					name,
					"exec",
					`Run ${oneLine(input.command ?? input.path ?? "", 60)}`,
					null,
					nextStep(ctx),
				);
				const facts = {
					command: {
						command:
							input.command ?? [input.path, ...(input.args ?? [])].join(" "),
						on: name,
					},
				};
				if (result.exitCode === -1)
					return {
						text: `The command did not finish within ${timeout} seconds and is still running in the machine (it was not stopped). ${hidden(result.stderr)}`.trim(),
						facts,
					};
				const lines = [
					`Exit code: ${result.exitCode}`,
					stream("stdout", result.stdout),
					stream("stderr", result.stderr),
				];
				if (result.truncated)
					lines.push(
						`The output was cut at ${EXEC_MAX_OUTPUT_BYTES} bytes per stream.`,
					);
				return { text: lines.join("\n"), facts };
			}),
	});

	registry.registerTool<FileReadInput>({
		name: "machine_file_read",
		shows: "read",
		policy: { app: "shells", kind: "change" },
		description:
			"Read a text file in a machine through its guest agent. A file above maxBytes (default 64 KiB, at most 256 KiB) is refused: read part of it with machine_exec instead. Binary files are not returned.",
		// Control, not read: a file in a guest can be a private key, so this asks like `machine_exec cat` does.
		risk: "control",
		input: FileReadInput,
		machine: (input, run) => input.machine ?? run.active,
		execute: (input, ctx) =>
			guarded(async () => {
				const name = machineOf(ctx, input.machine);
				await requireRunning(name);
				const bytes = await driver.guestFileRead(
					name,
					input.path,
					input.maxBytes ?? READ_DEFAULT_BYTES,
					{ signal: ctx.signal },
				);
				let text: string;
				try {
					text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
				} catch {
					throw new ToolFailure(
						`The file is not text (${bytes.length} bytes). Look at it with machine_exec, for example with hexdump or base64.`,
					);
				}
				return {
					text:
						text.length > 0 ? hidden(text, input.path) : "(the file is empty)",
				};
			}),
	});

	registry.registerTool<FileWriteInput>({
		name: "machine_file_write",
		shows: "change",
		policy: { app: "shells", kind: "change" },
		description:
			"Write a file in a machine through its guest agent (creates it or replaces it). content is UTF-8 text, or base64 when encoding is base64. At most 1 MiB. mode is octal permissions such as 0644 (Linux guests).",
		risk: "control",
		input: FileWriteInput,
		machine: (input, run) => input.machine ?? run.active,
		execute: (input, ctx) =>
			guarded(async () => {
				const name = machineOf(ctx, input.machine);
				await beforeActing(ctx, name);
				const data =
					input.encoding === "base64"
						? Buffer.from(input.content, "base64")
						: Buffer.from(input.content, "utf8");
				if (data.length > WRITE_MAX_BYTES)
					throw new ToolFailure(
						`A file written in one call is at most ${WRITE_MAX_BYTES} bytes.`,
					);
				const after = textOf(data);
				// a call whose view is not kept (over MCP) reads nothing, unless the text holds neod's mark
				const marked = after?.includes(MASK) ?? false;
				const before =
					ctx.keepsView || marked
						? await guestText(name, input.path, ctx.signal)
						: undefined;
				if (marked)
					assertNothingMasked(
						before ?? "",
						after as string,
						"Leave the hidden value alone; change only the other lines.",
					);
				await driver.guestFileWrite(
					name,
					input.path,
					data,
					input.mode !== undefined ? Number.parseInt(input.mode, 8) : undefined,
					{ signal: ctx.signal },
				);
				announce(
					ctx,
					name,
					"file",
					`Write ${oneLine(input.path, 60)}`,
					null,
					nextStep(ctx),
				);
				return {
					text: `Wrote ${data.length} bytes to ${oneLine(input.path, 200)}.`,
					...(ctx.keepsView &&
						before !== undefined &&
						after !== undefined && {
							// masked as the file tools mask it, and as a read of it in the machine does
							facts: machineChange(input.path, before, after),
						}),
				};
			}),
	});

	// ---- machine_wait ----

	const waitFor = async (
		input: WaitInput,
		ctx: ToolCtx,
	): Promise<ToolResult> => {
		const name = machineOf(ctx, input.machine);
		const limitMs = (input.timeoutSec ?? WAIT_DEFAULT_SECONDS) * 1000;
		const started = clock.now();
		const left = () => started + limitMs - clock.now();
		const timedOut = (what: string) =>
			`Timed out after ${Math.round((clock.now() - started) / 1000)} seconds: ${what}`;

		if (input.until === "screen_stable") {
			const needMs = (input.seconds ?? STABLE_DEFAULT_SECONDS) * 1000;
			await requireRunning(name);
			let hash = "";
			let since = clock.now();
			let bytes: Buffer = Buffer.alloc(0);
			for (;;) {
				bytes = await grab(ctx, name);
				const now = clock.now();
				const current = sha256(bytes);
				if (current !== hash) {
					hash = current;
					since = now;
				}
				const stable = now - since >= needMs;
				if (stable || left() <= 0) {
					const shot = await present(ctx, name, bytes);
					return {
						text: `${
							stable
								? `The screen has not changed for ${Math.round((now - since) / 1000)} seconds.`
								: timedOut("the screen kept changing.")
						} ${shot.text}`,
						shotIds: [shot.id],
					};
				}
				await clock.sleep(Math.min(SCREEN_POLL_MS, left()), ctx.signal);
			}
		}

		for (;;) {
			const machine = await driver.get(name);
			if (!machine)
				throw new ToolFailure(`There is no machine named "${name}".`);
			if (input.until === "running" && machine.state === "running")
				return { text: `The machine "${name}" is running.` };
			if (input.until === "shutdown" && machine.state === "stopped")
				return { text: `The machine "${name}" has shut down.` };
			if (input.until === "ip" && machine.state === "running") {
				const address = await driver.addresses(name);
				if (address)
					return {
						text: `The machine "${name}" has the address ${address.ip} (seen through ${address.source}).`,
					};
			}
			if (left() <= 0)
				return {
					text: timedOut(
						input.until === "ip"
							? `the machine "${name}" has no address yet (it is ${machine.state}).`
							: `the machine "${name}" is ${machine.state}.`,
					),
				};
			await clock.sleep(Math.min(STATE_POLL_MS, left()), ctx.signal);
		}
	};

	registry.registerTool<WaitInput>({
		name: "machine_wait",
		shows: "none",
		// Waiting for the screen shows it (a screenshot); waiting for the machine's state only looks at the machine.
		policy: (input) =>
			input.until === "screen_stable"
				? { app: "shells", kind: "change" }
				: { app: "machines", kind: "view" },
		description:
			"Wait until a machine is running, has an IP address, has shut down, or its screen has stopped changing for some seconds (screen_stable returns a screenshot). Waits at most timeoutSec (default 120, at most 900) and then says what the state is.",
		risk: "read",
		returnsScreenshots: true,
		input: WaitInput,
		machine: (input, run) => input.machine ?? run.active,
		execute: (input, ctx) => guarded(() => waitFor(input, ctx)),
	});
}

/**
 * The module `tools/index.ts` lists. It reads its dependencies from `deps.vm` and registers nothing when they are missing (a
 * server without a VM driver, or a test of another tool).
 */
export const vmToolModule: ToolModule = (registry, deps) => {
	const vm = deps.vm as VmToolDeps | undefined;
	if (vm) registerVmTools(registry, vm);
};
