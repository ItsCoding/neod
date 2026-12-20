const INSPECT = Symbol.for("nodejs.util.inspect.custom");

/**
 * A value that must never reach a log line, an API response, or an error
 * message. Reading it is deliberately noisy at the call site: reveal().
 */
export class Secret {
	readonly #value: string;

	constructor(value: string) {
		this.#value = value;
	}

	reveal(): string {
		return this.#value;
	}

	toString(): "[secret]" {
		return "[secret]";
	}

	toJSON(): "[secret]" {
		return "[secret]";
	}

	[INSPECT](): "[secret]" {
		return "[secret]";
	}
}
