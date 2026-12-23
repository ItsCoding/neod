/**
 * Memory cannot do it now (disk full, NAS gone, too much at once): nothing is lost, the computer sends again after
 * `retryAfter` seconds. The message is a code, never a path or a word from a conversation.
 */
export class MemoryLater extends Error {
	constructor(readonly retryAfter = 60) {
		super("later");
		this.name = "MemoryLater";
	}
}

/** The rows may not be stored (any more): the answer of the owner forbids it. */
export class MemoryStopped extends Error {
	constructor() {
		super("stopped");
		this.name = "MemoryStopped";
	}
}
