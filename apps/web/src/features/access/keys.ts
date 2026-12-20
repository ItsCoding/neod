import type { RouterOutputs } from "@/lib/trpc";

/** `access.mine`: the network of this session and what each app allows there. */
export const accessMineKey = ["access", "mine"] as const;
export type AccessMine = RouterOutputs["access"]["mine"];
/** `access.policy`: the stored policy, for the Network access page. */
export const accessPolicyKey = ["access", "policy"] as const;
