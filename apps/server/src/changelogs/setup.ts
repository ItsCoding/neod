import type { ExposureFacts } from "../maintenance/exposure.js";
import type { SetupStack } from "./prompt.js";

// What the model is told about how a stack is reached (spec 7.3: "which services are published"), in words. Read from the same
// facts as the exposure tiers; nothing here is a secret.

/** The stack as the model reads it: its compose file as stored, the names and values of its secrets (hidden by the prompt). */
export interface StackSource {
	/** Null: no such stack. */
	setup(name: string): Promise<{
		compose: string;
		secretKeys: string[];
		secretValues: string[];
	} | null>;
}

export function describePublishing(
	stackName: string,
	facts: ExposureFacts,
): string[] {
	const stack = facts.stacks.find((s) => s.name === stackName);
	if (!stack) return [];
	const words: string[] = [];
	for (const h of facts.hostnames)
		if (h.enabled && h.stackId === stack.id)
			words.push(
				h.withAccess
					? "a public name behind an access login"
					: "a public name that anyone on the internet can open",
			);
	for (const e of facts.exposures)
		if (e.enabled && e.stackId === stack.id)
			words.push(
				e.access === "lan"
					? "an internal name on the local network"
					: "an internal name on the Tailscale network only",
			);
	for (const r of facts.routes)
		if (r.ownerKind === "stack" && r.ownerRef === stack.id)
			words.push(
				r.access === "lan"
					? "a gateway route on the local network"
					: "a gateway route on the Tailscale network only",
			);
	if (stack.direct) words.push("a port on the host's local network address");
	return [...new Set(words)];
}

/** The setups of the stacks that run an image; a stack that is gone is left out. */
export async function stackSetups(
	names: string[],
	source: StackSource,
	facts: () => Promise<ExposureFacts>,
): Promise<SetupStack[]> {
	const known = await facts().catch(() => null);
	const out: SetupStack[] = [];
	for (const name of names.slice(0, 5)) {
		const setup = await source.setup(name);
		if (!setup) continue;
		out.push({
			name,
			compose: setup.compose,
			secretKeys: setup.secretKeys,
			secretValues: setup.secretValues,
			published: known ? describePublishing(name, known) : [],
		});
	}
	return out;
}
