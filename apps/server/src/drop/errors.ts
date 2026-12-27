import { NeoError, type NeoErrorCode } from "@neo/shared";

/** Why a Drop call was refused; the HTTP routes turn it into a status, tRPC into the matching NeoError code. */
export type DropReason =
	| "bad-input"
	| "quota"
	| "too-large"
	| "offset"
	| "checksum"
	| "not-found"
	| "incomplete"
	| "forbidden"
	/** A guest already has an upload that is still moving. */
	| "taken"
	/** neod is about to restart: nothing new is taken for a moment. */
	| "busy";

const STATUS: Record<DropReason, number> = {
	busy: 503,
	"bad-input": 400,
	quota: 413,
	"too-large": 413,
	offset: 409,
	checksum: 422,
	"not-found": 404,
	incomplete: 409,
	forbidden: 403,
	taken: 409,
};

const CODE: Record<DropReason, NeoErrorCode> = {
	busy: "UNAVAILABLE",
	"bad-input": "INVALID",
	quota: "INVALID",
	"too-large": "INVALID",
	offset: "CONFLICT",
	checksum: "INVALID",
	"not-found": "NOT_FOUND",
	incomplete: "CONFLICT",
	forbidden: "FORBIDDEN",
	taken: "CONFLICT",
};

/**
 * A refusal of the Drop module. It is a `NeoError` (so tRPC maps it and `data.neoCode` is set) that also knows the HTTP status
 * its plain routes answer with and a machine-readable `reason` the upload client branches on.
 */
export class DropError extends NeoError {
	readonly reason: DropReason;
	readonly status: number;
	/** Extra fields for the body of a plain HTTP answer (the server's offset on a 409). */
	readonly extra: Record<string, unknown>;

	constructor(
		reason: DropReason,
		message: string,
		extra: Record<string, unknown> = {},
	) {
		super(CODE[reason], message);
		this.name = "DropError";
		this.reason = reason;
		this.status = STATUS[reason];
		this.extra = extra;
	}
}
