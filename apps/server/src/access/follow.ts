/**
 * Open connections follow the access policy. Each one is held with what judged it when it opened (`judge`, which throws when
 * the connection may not stay) and with what ends it (`end`). The judge runs when the connection is handed in and again after
 * every change of the stored policy. `writePolicy` tells of a change after its transaction; the command is another process, so
 * while anything is held or watched the stored policy is also read once a second. The server watches it for as long as it
 * hands out desktop grants, so there the timer runs all the time: one small read a second.
 */
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { NeoError } from "@neo/shared";
import type { Db } from "../db/open.js";
import { onPolicyWritten, storedPolicy } from "./policy.js";

export interface Follow {
	/** Holds an open connection until the returned function is called, or until it is ended. `end` is called once at most. */
	hold(
		judge: () => void | Promise<void>,
		end: (refusal: NeoError) => void,
	): () => void;
	/** Tells `listener` after each change, before the held connections are judged. */
	watch(listener: () => void): () => void;
	/** Taken from the stored policy as last seen: the same for the same policy, also after a restart. */
	revision(): string;
	/** True the first time `key` is asked about since the last change: what one change ends is written down once. */
	first(key: string): boolean;
	stop(): void;
}

/** How a socket handler hands in its socket: judged with what judged the upgrade's request. Returns the release. */
export type FollowSocket = (
	request: IncomingMessage,
	end: (refusal: NeoError) => void,
) => () => void;

interface Held {
	judge: () => void | Promise<void>;
	end: (refusal: NeoError) => void;
}

const POLL_MS = 1000;

export function createFollow(options: {
	db: Db;
	/** Runs after a change and before anything is judged: what a judge reads from memory is read again. */
	reload?: () => void;
	pollMs?: number;
	onError?: (error: unknown) => void;
}): Follow {
	const { db } = options;
	const held = new Set<Held>();
	const listeners = new Set<() => void>();
	let seen = storedPolicy(db);
	/** What has been said since the last change (`first`). */
	const said = new Set<string>();
	let timer: ReturnType<typeof setInterval> | undefined;

	const report = (error: unknown) => options.onError?.(error);

	const idle = () => {
		if (held.size > 0 || listeners.size > 0) return;
		clearInterval(timer);
		timer = undefined;
	};

	const judge = (one: Held) => {
		void Promise.resolve()
			.then(() => (held.has(one) ? one.judge() : undefined))
			.catch((cause: unknown) => {
				if (!held.delete(one)) return;
				idle();
				// Whatever the judge could not decide ends too.
				if (!(cause instanceof NeoError)) report(cause);
				const refusal =
					cause instanceof NeoError
						? cause
						: new NeoError("FORBIDDEN", "Not available.");
				try {
					one.end(refusal);
				} catch (error) {
					report(error);
				}
			});
	};

	const check = () => {
		let now: string;
		try {
			now = storedPolicy(db);
		} catch (error) {
			report(error);
			return;
		}
		if (now === seen) return;
		seen = now;
		said.clear();
		try {
			options.reload?.();
		} catch (error) {
			report(error);
		}
		for (const listener of [...listeners]) {
			try {
				listener();
			} catch (error) {
				report(error);
			}
		}
		for (const one of [...held]) judge(one);
	};

	const busy = () => {
		if (timer) return;
		timer = setInterval(check, options.pollMs ?? POLL_MS);
		timer.unref();
	};

	const unwritten = onPolicyWritten(db, check);

	return {
		hold(judgeIt, end) {
			// a change nobody was there to see counts before this one is added
			check();
			const one: Held = { judge: judgeIt, end };
			held.add(one);
			busy();
			judge(one);
			return () => {
				held.delete(one);
				idle();
			};
		},
		watch(listener) {
			check();
			listeners.add(listener);
			busy();
			return () => {
				listeners.delete(listener);
				idle();
			};
		},
		revision: () =>
			createHash("sha256").update(seen).digest("hex").slice(0, 16),
		first(key) {
			if (said.has(key)) return false;
			said.add(key);
			return true;
		},
		stop() {
			unwritten();
			held.clear();
			listeners.clear();
			idle();
		},
	};
}
