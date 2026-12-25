import { z } from "zod";

export const NeoErrorCode = z.enum([
	"UNAUTHENTICATED",
	"FORBIDDEN",
	"NOT_FOUND",
	"CONFLICT",
	"INVALID",
	"UNAVAILABLE",
	"INTERNAL",
]);

export type NeoErrorCode = z.infer<typeof NeoErrorCode>;

export class NeoError extends Error {
	readonly code: NeoErrorCode;
	/**
	 * neod said no by itself: nothing was tried at another computer. The page does not count it as that computer not
	 * answering.
	 */
	readonly neodOwn: boolean;

	constructor(code: NeoErrorCode, message: string, neodOwn = false) {
		super(message);
		this.name = "NeoError";
		this.code = code;
		this.neodOwn = neodOwn;
	}

	toJSON(): { name: string; code: NeoErrorCode; message: string } {
		return { name: this.name, code: this.code, message: this.message };
	}
}

/** The FORBIDDEN refusal of a terminal call over a transport the rule does not allow (plain HTTP outside loopback and Tailscale). */
export const TRANSPORT_REFUSED_MESSAGE =
	"The terminal needs HTTPS, Tailscale or a local connection until the gateway is set up";
