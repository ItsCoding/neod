import type { AppRouter } from "@neo/server";
import type { inferRouterInputs } from "@trpc/server";
import type { RouterOutputs } from "@/lib/trpc";

// The shapes of what the facts screens ask of neod, under the names the screens use. All of them are the router's own.

type Facts = RouterOutputs["memory"]["facts"];
type Draw = RouterOutputs["memory"]["draw"];
// The server does not export its names for these, and TypeScript cannot write a type that has none of its own: a mapped
// copy gets the name given here.
type Own<T> = { [K in keyof T]: T[K] };

export type FactFilter =
	inferRouterInputs<AppRouter>["memory"]["facts"]["list"];
/** How sure, as the screens say it. "seen" is a guess with a sentence it comes from. */
export type HowSure = NonNullable<FactFilter["how"]>;

export type FactRow = Own<Facts["list"]["facts"][number]>;
export type FactList = Own<Omit<Facts["list"], "facts"> & { facts: FactRow[] }>;
export type FactDetail = {
	fact: FactRow;
	history: FactRow[];
	/** The others that say the same; absent in a fixture from before. */
	same?: FactRow[];
};
export type DrawStatus = Draw["status"];
export type DrawState = DrawStatus["state"];
