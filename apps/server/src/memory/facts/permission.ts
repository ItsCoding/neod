import { givesPermission, type MemoryFact } from "@neo/shared";

export { givesPermission };

/** A fact that is not told to a model: it reads like a permission, and the owner has not confirmed it. */
export const heldBack = (
	fact: Pick<MemoryFact, "level" | "text" | "quote">,
): boolean =>
	fact.level !== "owner" && [fact.text, fact.quote ?? ""].some(givesPermission);
