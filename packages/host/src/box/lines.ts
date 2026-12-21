import { Readable } from "node:stream";

/** A line that breaks the rules (too long). The message is a fixed phrase, never part of the line. */
export class LineError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LineError";
	}
}

/**
 * Reads `\n` separated lines of at most `maxLine` bytes from a stream, one at a time and only when asked (so a slow reader
 * back-pressures the writer). It reads in paused mode (`readable` and `read()`), so that `takeover` can give the stream back in
 * its plain initial state with the bytes it read ahead put in front of the rest: a stream session sends one JSON line and raw
 * bytes after it, and those bytes reach their reader exactly as they came.
 */
export class LineReader {
	private buf: Buffer = Buffer.alloc(0);
	private ended = false;
	private detached = false;
	private waiter: (() => void) | undefined;

	constructor(
		private readonly source: Readable,
		private readonly maxLine: number,
	) {
		source.on("readable", this.wake);
		source.on("end", this.onEnd);
		source.on("close", this.onEnd);
		source.on("error", this.onEnd);
	}

	private readonly wake = (): void => {
		const waiter = this.waiter;
		this.waiter = undefined;
		waiter?.();
	};

	private readonly onEnd = (): void => {
		this.ended = true;
		this.wake();
	};

	/** Takes what the source has, as long as there is no complete line yet and the line is not too long. */
	private pull(): void {
		while (!this.buf.includes(10) && this.buf.length <= this.maxLine) {
			const chunk = this.source.read() as Buffer | string | null;
			if (chunk === null) return;
			this.buf = Buffer.concat([
				this.buf,
				typeof chunk === "string" ? Buffer.from(chunk) : chunk,
			]);
		}
	}

	/** The next line, `null` at the end of the stream (an unfinished last line is dropped); throws `LineError` for a line that is too long. */
	async readLine(): Promise<string | null> {
		for (;;) {
			this.pull();
			const end = this.buf.indexOf(10);
			if (end >= 0) {
				if (end > this.maxLine) throw new LineError("line too long");
				const line = this.buf.subarray(0, end).toString("utf8");
				this.buf = this.buf.subarray(end + 1);
				return line;
			}
			if (this.buf.length > this.maxLine) throw new LineError("line too long");
			if (this.ended || this.detached) return null;
			await new Promise<void>((resolve) => {
				this.waiter = resolve;
			});
		}
	}

	/**
	 * Stops reading lines and returns the source with the bytes read ahead in front of the rest. The returned stream is the source
	 * itself, so its other direction (a duplex's writable side) stays usable; only after the source has ended it is a new one.
	 */
	takeover(): Readable {
		this.detached = true;
		this.source.off("readable", this.wake);
		this.source.off("end", this.onEnd);
		this.source.off("close", this.onEnd);
		this.source.off("error", this.onEnd);
		this.wake();
		const rest = this.buf;
		this.buf = Buffer.alloc(0);
		if (this.ended) return Readable.from(rest.length > 0 ? [rest] : []);
		if (rest.length > 0) this.source.unshift(rest);
		return this.source;
	}
}
