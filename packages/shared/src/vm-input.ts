import { z } from "zod";

// What the Assistant sends into a machine (spec 6) and what a command in the guest returns (spec 5, machine_exec). The guest
// agent and the VM drivers (packages/host) take these shapes; the tools validate their input with them.

const pixel = z.number().int().nonnegative();

/**
 * One input event for a machine's screen or keyboard. Pointer and scroll positions are guest pixels (the screenshot scale is
 * undone before a request is made, spec 6). `buttons` is the RFB button mask.
 */
export const InputEvent = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("key"),
		key: z.string().min(1),
		/** Undefined means a full press (down and up). */
		down: z.boolean().optional(),
	}),
	z.object({ type: z.literal("text"), text: z.string().min(1) }),
	z.object({
		type: z.literal("pointer"),
		x: pixel,
		y: pixel,
		buttons: z.number().int().nonnegative(),
	}),
	z.object({
		type: z.literal("scroll"),
		x: pixel,
		y: pixel,
		dx: z.number().int(),
		dy: z.number().int(),
	}),
]);
export type InputEvent = z.infer<typeof InputEvent>;

/** A command run in the guest through the guest agent (no shell unless the caller asks for one). */
export const GuestExecRequest = z.object({
	path: z.string().min(1),
	args: z.array(z.string()),
	env: z.record(z.string(), z.string()).optional(),
	stdin: z.string().optional(),
	timeoutMs: z.number().int().positive(),
	maxOutputBytes: z.number().int().positive(),
});
export type GuestExecRequest = z.infer<typeof GuestExecRequest>;

export const GuestExecResult = z.object({
	exitCode: z.number().int(),
	stdout: z.string(),
	stderr: z.string(),
	/** True when the output was cut at `maxOutputBytes`. */
	truncated: z.boolean(),
});
export type GuestExecResult = z.infer<typeof GuestExecResult>;
