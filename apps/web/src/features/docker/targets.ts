import type { ComposeService } from "@neo/shared";

export type ServiceTarget = { service: string; port: number };

/** The ports a stack's services listen on (published in the compose file or exposed): the targets of a name. */
export function serviceTargets(
	services: Pick<ComposeService, "name" | "ports" | "exposes">[],
): ServiceTarget[] {
	const out: ServiceTarget[] = [];
	for (const s of services) {
		const ports = new Set([...s.ports.map((p) => p.container), ...s.exposes]);
		for (const port of [...ports].sort((a, b) => a - b))
			out.push({ service: s.name, port });
	}
	return out;
}

export const targetValue = (t: ServiceTarget) => `${t.service}:${t.port}`;
