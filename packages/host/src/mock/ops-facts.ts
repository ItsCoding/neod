import {
	type OpsFacts,
	type OpsRole,
	type OpsUnitFact,
	opsServicesOf,
} from "@neo/shared";

export interface MockOpsFactsOptions {
	role?: OpsRole;
	now?: () => number;
	/** Fields of single units, by name: `{ "neo-caddy.service": { active: "failed" } }`. Asked at every read. */
	units?: () => Record<string, Partial<OpsUnitFact>>;
	/** Any other field of the answer. Asked at every read. */
	over?: () => Partial<OpsFacts>;
}

const MIB = 2 ** 20;

/** `ops.facts` of a healthy mock host that was started three days ago: nothing of the computer it runs on is read. */
export function createMockOpsFacts(
	opts: MockOpsFactsOptions = {},
): () => Promise<OpsFacts> {
	const now = opts.now ?? Date.now;
	const role = opts.role ?? "panel";
	const startedAt = now() - 3 * 24 * 3_600_000;
	return async () => {
		const changes = opts.units?.() ?? {};
		return {
			at: now(),
			bootId:
				role === "panel"
					? "00000000-0000-4000-8000-000000000001"
					: "00000000-0000-4000-8000-000000000002",
			startedAt,
			virtual: false,
			units: opsServicesOf(role)
				.flatMap((row) => [...row.units])
				.map((unit, i) => ({
					unit,
					load: "loaded",
					active: "active",
					sub: unit.endsWith(".socket") ? "listening" : "running",
					result: "success",
					enabled: "enabled",
					restarts: unit.endsWith(".socket") ? null : 0,
					exitStatus: unit.endsWith(".socket") ? null : 0,
					activeSince: startedAt + 20_000,
					changedAt: startedAt + 20_000,
					memoryBytes: (24 + i * 7) * MIB,
					...changes[unit],
				})),
			runs: [],
			terminals: role === "panel" ? 2 : 0,
			rootEncrypted: false,
			...opts.over?.(),
		};
	};
}

export type MockOpsEvent = { service: string } | { host: "reboot" };

/** The facts of a mock computer that can be restarted, and its services too: a few seconds after it was asked for there is a new start. */
export function createMockServices(opts: MockOpsFactsOptions = {}): {
	facts: () => Promise<OpsFacts>;
	/** What the mock helper tells. */
	on(event: MockOpsEvent): void;
} {
	const now = opts.now ?? Date.now;
	const role = opts.role ?? "panel";
	const starts = new Map<string, number>();
	let boots = 0;
	let bootedAt: number | null = null;
	return {
		facts: createMockOpsFacts({
			...opts,
			over: () => ({
				...(bootedAt !== null &&
					now() >= bootedAt && {
						bootId: `00000000-0000-4000-9000-${String(boots).padStart(12, "0")}`,
						startedAt: bootedAt,
					}),
				...opts.over?.(),
			}),
			units: () => {
				const changes: Record<string, Partial<OpsUnitFact>> = {
					...opts.units?.(),
				};
				for (const [unit, at] of starts)
					if (now() >= at)
						changes[unit] = {
							...changes[unit],
							activeSince: at,
							changedAt: at,
						};
				return changes;
			},
		}),
		on(event) {
			if ("host" in event) {
				boots += 1;
				bootedAt = now() + 5000;
				return;
			}
			const row = opsServicesOf(role).find((r) => r.id === event.service);
			for (const unit of row?.restartUnits ?? row?.units ?? [])
				starts.set(unit, now() + 2000);
		},
	};
}
