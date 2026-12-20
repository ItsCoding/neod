import { NeoError } from "@neo/shared";
import { z } from "zod";

/** Body of every contract stub of phase 1. The lane that implements a procedure stops using it. */
export function notImplemented(): never {
	throw new NeoError("UNAVAILABLE", "not implemented");
}

/** The subscription flavour: an async generator of `T` that fails on its first step. */
export async function* notImplementedStream<T>(): AsyncGenerator<T> {
	yield* [] as T[];
	notImplemented();
}

/** Output of the contract's mutations that return nothing, like `auth.logout`. */
export const Ok = z.object({ ok: z.literal(true) });
