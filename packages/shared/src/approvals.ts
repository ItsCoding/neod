// Approving a new browser from an approved device: what the server says to the screens. No shape here has a field for the
// code, so an approved device cannot be told it.
import { z } from "zod";

/** How a request ended. It leaves "waiting" for one of these once. */
export const RequestOutcome = z.enum([
	"approved",
	"refused",
	"expired",
	"too-many",
]);
export type RequestOutcome = z.infer<typeof RequestOutcome>;

/** Who answered: a device of the owner (with its name), the power button or the command at the server. */
export const AnsweredBy = z.strictObject({
	via: z.enum(["device", "button", "cli"]),
	device: z.string().nullable(),
});
export type AnsweredBy = z.infer<typeof AnsweredBy>;

const Id = z.string().min(1).max(64);
const RequestNetwork = z.enum(["lan", "tailscale", "internet"]);
const Method = z.enum(["password", "passkey"]);

/** A browser that waits, as an approved device is shown it. */
export const BrowserRequest = z.strictObject({
	id: Id,
	browser: z.string(),
	network: RequestNetwork,
	address: z.string(),
	method: Method,
	createdAt: z.number(),
	expiresAt: z.number(),
	triesLeft: z.number().int(),
});
export type BrowserRequest = z.infer<typeof BrowserRequest>;

/** One answered a moment ago, so that a popup that is still open can say what became of it. */
export const BrowserAnswer = z.strictObject({
	id: Id,
	browser: z.string(),
	network: RequestNetwork,
	outcome: RequestOutcome,
	answeredBy: AnsweredBy.nullable(),
	at: z.number(),
});
export type BrowserAnswer = z.infer<typeof BrowserAnswer>;

/** A line of the list "Browser approvals". */
export const BrowserApproval = z.strictObject({
	id: Id,
	browser: z.string(),
	network: RequestNetwork,
	address: z.string(),
	method: Method,
	createdAt: z.number(),
	/** `unused`: approved, and no browser picked the approval up. */
	outcome: z.union([RequestOutcome, z.enum(["waiting", "unused"])]),
	answeredBy: AnsweredBy.nullable(),
	answeredAt: z.number().nullable(),
});
export type BrowserApproval = z.infer<typeof BrowserApproval>;

export const ApprovalsView = z.strictObject({
	/** Whether this session's network is one a device may approve from (refusing works from every one). */
	canApprove: z.boolean(),
	/** This session's network: it decides what the popup says where only refusing works. */
	here: RequestNetwork,
	requests: z.array(BrowserRequest),
	answered: z.array(BrowserAnswer),
});
export type ApprovalsView = z.infer<typeof ApprovalsView>;

export const ApproveBrowserInput = z.strictObject({
	id: Id,
	/** As typed: in any case, with or without the space between the two groups. */
	code: z.string().min(1).max(32),
});
export type ApproveBrowserInput = z.infer<typeof ApproveBrowserInput>;

export const ApproveBrowserResult = z.discriminatedUnion("outcome", [
	z.strictObject({ outcome: z.literal("approved") }),
	z.strictObject({
		outcome: z.literal("wrong-code"),
		/** 0: that was the last one, the request has ended. */
		triesLeft: z.number().int(),
	}),
	z.strictObject({
		outcome: z.literal("closed"),
		state: RequestOutcome,
		answeredBy: AnsweredBy.nullable(),
	}),
	/** The new browser's network does not (or no longer) take approvals from devices. */
	z.strictObject({ outcome: z.literal("not-offered") }),
]);
export type ApproveBrowserResult = z.infer<typeof ApproveBrowserResult>;

export const RefuseBrowserInput = z.strictObject({ id: Id });

export const RefuseBrowserResult = z.discriminatedUnion("outcome", [
	z.strictObject({
		outcome: z.literal("refused"),
		/** What the browser proved itself with: the owner changes the password, or removes the passkey. */
		method: Method,
	}),
	z.strictObject({
		outcome: z.literal("closed"),
		state: RequestOutcome,
		answeredBy: AnsweredBy.nullable(),
		method: Method.nullable(),
	}),
]);
export type RefuseBrowserResult = z.infer<typeof RefuseBrowserResult>;

/** The note after the update, and whether a push message can reach any approved device. */
export const ApprovalsNote = z.strictObject({
	show: z.boolean(),
	pushDevices: z.number().int(),
});
export type ApprovalsNote = z.infer<typeof ApprovalsNote>;

/** At most this many push messages about waiting browsers in an hour; later ones still show inside neod. */
export const APPROVAL_PUSHES_PER_HOUR = 5;
