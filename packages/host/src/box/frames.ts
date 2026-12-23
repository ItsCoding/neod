import { BOX_DOCKER_LIMITS } from "@neo/shared/box-docker";
import { NeoError } from "@neo/shared/errors";

// The frames of a shell on another box (`docker.shell`): one byte stream carries the terminal's data and its size, so each piece says
// what it is: `[type:1][length:4, big endian][bytes]`. Data goes both ways, a resize only to the box, the exit code only back.

const TYPES = { data: 0, resize: 1, exit: 2 } as const;
export type FrameType = keyof typeof TYPES;

/** A frame's payload is at most this many bytes. */
export const MAX_FRAME_BYTES = 64 * 1024;
const HEADER = 5;

export interface Frame {
	type: FrameType;
	data: Buffer;
}

function frame(type: FrameType, payload: Uint8Array): Buffer {
	const out = Buffer.allocUnsafe(HEADER + payload.length);
	out.writeUInt8(TYPES[type], 0);
	out.writeUInt32BE(payload.length, 1);
	out.set(payload, HEADER);
	return out;
}

/** The data frames of `data`: none for nothing, several for more than a frame holds. */
export function dataFrames(data: Uint8Array): Buffer[] {
	const out: Buffer[] = [];
	for (let at = 0; at < data.length; at += MAX_FRAME_BYTES)
		out.push(frame("data", data.subarray(at, at + MAX_FRAME_BYTES)));
	return out;
}

export function resizeFrame(cols: number, rows: number): Buffer {
	const size = Buffer.alloc(4);
	size.writeUInt16BE(clampSize(cols), 0);
	size.writeUInt16BE(clampSize(rows), 2);
	return frame("resize", size);
}

const clampSize = (value: number): number =>
	Math.min(BOX_DOCKER_LIMITS.SHELL_SIZE, Math.max(1, Math.floor(value) || 1));

/** The size of a resize frame, or null when it is none (the wrong length, 0, or more than 1000). */
export function decodeResize(
	payload: Buffer,
): { cols: number; rows: number } | null {
	if (payload.length !== 4) return null;
	const cols = payload.readUInt16BE(0);
	const rows = payload.readUInt16BE(2);
	const max = BOX_DOCKER_LIMITS.SHELL_SIZE;
	return cols >= 1 && cols <= max && rows >= 1 && rows <= max
		? { cols, rows }
		: null;
}

export function exitFrame(code: number): Buffer {
	const payload = Buffer.alloc(4);
	payload.writeInt32BE(code | 0, 0);
	return frame("exit", payload);
}

/** Puts the frames of a stream together. Throws for a type it does not know and for a length over the limit. */
export class FrameDecoder {
	private buffer: Buffer = Buffer.alloc(0);

	push(chunk: Buffer): Frame[] {
		this.buffer =
			this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
		const out: Frame[] = [];
		while (this.buffer.length >= HEADER) {
			const code = this.buffer.readUInt8(0);
			const length = this.buffer.readUInt32BE(1);
			const type = (Object.keys(TYPES) as FrameType[]).find(
				(t) => TYPES[t] === code,
			);
			if (!type || length > MAX_FRAME_BYTES)
				throw new NeoError("INTERNAL", "not a frame of a shell");
			if (this.buffer.length < HEADER + length) break;
			out.push({
				type,
				data: Buffer.from(this.buffer.subarray(HEADER, HEADER + length)),
			});
			this.buffer = this.buffer.subarray(HEADER + length);
		}
		return out;
	}
}
