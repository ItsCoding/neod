import type { AppRouter } from "@neo/server";
import type { inferRouterInputs } from "@trpc/server";
import type { RouterOutputs } from "@/lib/trpc";

// The shapes of what the facts screens ask of neod, under the names the screens use. All of them are the router's own.

type Facts = RouterOutputs["memory"]["facts"];
type Draw = RouterOutputs["memory"]["draw"];

export type FactFilter =
	inferRouterInputs<AppRouter>["memory"]["facts"]["list"];
/** How sure, as the screens say it. "seen" is a guess with a sentence it comes from. */
export type HowSure = NonNullable<FactFilter["how"]>;

export type FactList = Facts["list"];
export type FactRow = FactList["facts"][number];
export type DrawStatus = Draw["status"];
export type DrawState = DrawStatus["state"];
