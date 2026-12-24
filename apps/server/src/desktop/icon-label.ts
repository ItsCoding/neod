import { looseYaml } from "../stacks/compose-yaml.js";

/** The compose label an owner sets on a service to say where its icon is (milestone AI), next to neo's own `dev.neo.*` ones. */
export const ICON_LABEL = "neo.icon";

/**
 * The `neo.icon` label of one service of a compose file, or undefined. The text is the owner's compose file read as data
 * (no interpolation, nothing is run); a label written as a list (`- neo.icon=/logo.png`) or as a map both count. A value
 * is not checked here: `parseIconLabel` decides what it means.
 */
export function iconLabelOf(
	composeText: string,
	service: string,
): string | undefined {
	const doc = looseYaml(composeText)?.doc;
	const obj = (v: unknown): Record<string, unknown> | undefined =>
		typeof v === "object" && v !== null && !Array.isArray(v)
			? (v as Record<string, unknown>)
			: undefined;
	const labels = obj(obj(obj(doc)?.services)?.[service])?.labels;
	if (Array.isArray(labels)) {
		for (const item of labels) {
			if (typeof item !== "string") continue;
			const at = item.indexOf("=");
			if (at > 0 && item.slice(0, at).trim() === ICON_LABEL)
				return item.slice(at + 1).trim();
		}
		return undefined;
	}
	const value = obj(labels)?.[ICON_LABEL];
	return typeof value === "string" ? value.trim() : undefined;
}
