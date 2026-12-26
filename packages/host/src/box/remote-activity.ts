import {
	type BoxActivityReading,
	type BoxHardwareFacts,
	type BoxSystemFacts,
	type HostSample,
	type Machine,
	NeoError,
	POWER_UNREADABLE_MESSAGE,
} from "@neo/shared";
import type {
	ActivityDriver,
	ContainerRecord,
	ContainerStats,
	DomainStats,
	HardwareDriver,
	HelperClient,
} from "../ports.js";

// The drivers of a second box for the panel's collectors: they serve the one reading that was fetched from the box last
// (`activity.read`), so that the very code that turns this server's counters into rows does the same for a box. Nothing here
// asks the box anything.
//
// The rates of a box are measured by the box's monotonic clock, never by a wall clock that may be wrong or be set: every
// time of a sample is moved onto that clock. Times that are shown are the panel's.

export type RemoteContainer = Pick<
	ContainerRecord,
	"id" | "name" | "stack" | "project" | "service" | "state"
> & {
	/** Says which containers have a network of their own, and so a network number. */
	security?: { networkMode: string } | undefined;
};

export type RemoteMachine = Pick<
	Machine,
	"id" | "name" | "state" | "memoryMiB"
>;

export interface RemoteActivity {
	/** Takes a new reading; `at` is the panel's clock when it came. */
	take(reading: BoxActivityReading, at: number): void;
	/** Forgets everything that was read: the box went away. */
	clear(): void;
	readonly activity: Pick<ActivityDriver, "scopes" | "facts">;
	readonly hardware: HardwareDriver;
	/** Answers `power.read` with what the box's own helper said. */
	readonly helper: Pick<HelperClient, "call">;
	readonly docker: {
		containers(): Promise<RemoteContainer[]>;
		stats(): Promise<ContainerStats[]>;
	};
	readonly vm: {
		list(): Promise<RemoteMachine[]>;
		stats(): Promise<DomainStats[]>;
	};
	host(): HostSample | null;
	/** Processor threads of the box; 0 before the first reading. */
	cpuCount(): number;
	/** The box's monotonic clock of the last reading, in ms. */
	monotonic(): number;
	/** Why Docker or libvirt are not read at all on this box, when they are not there. */
	off(): { docker?: string; libvirt?: string };
}

const missing = (what: string): never => {
	throw new NeoError("UNAVAILABLE", `${what} could not be read`);
};

export function createRemoteActivity(): RemoteActivity {
	let reading: BoxActivityReading | null = null;
	/** The facts come every few readings: the last ones are kept. */
	let facts: BoxSystemFacts | null = null;
	let hardwareFacts: BoxHardwareFacts | null = null;
	/** From the box's wall clock to its monotonic one, for the last reading. */
	let shift = 0;
	const now = () => reading ?? missing("The box");

	return {
		take(next, at) {
			reading = next;
			shift = next.monotonicMs - next.at;
			// absent: not asked this time, the last ones hold. Null: asked, and the box could not read them.
			if (next.facts !== undefined) facts = next.facts && { ...next.facts, at };
			if (next.hardwareFacts) hardwareFacts = next.hardwareFacts;
		},
		clear() {
			reading = null;
			facts = null;
			hardwareFacts = null;
		},
		activity: {
			async scopes() {
				const scopes = now().scopes ?? missing("The cgroup files");
				return { ...scopes, at: scopes.at + shift };
			},
			async facts() {
				return facts ?? missing("The system numbers");
			},
		},
		hardware: {
			async read() {
				const raw = now().hardware ?? missing("The hardware files");
				return { ...raw, at: raw.at + shift };
			},
			async facts() {
				return hardwareFacts ?? missing("The hardware files");
			},
		},
		helper: {
			async call() {
				const { power, powerIssue } = now();
				if (power) return power as never;
				// the collector tells these apart by code and text, as it does for this server's own helper
				if (powerIssue === "old")
					throw new NeoError("INVALID", "Unknown operation");
				if (powerIssue === "unreadable")
					throw new NeoError("INTERNAL", POWER_UNREADABLE_MESSAGE);
				if (powerIssue === "no-helper")
					throw new NeoError("UNAVAILABLE", "neo-helper is not running");
				throw new NeoError("INTERNAL", "power.read failed");
			},
		},
		docker: {
			async containers() {
				const containers = now().containers ?? missing("Docker");
				return containers.map(({ networkMode, ...c }) => ({
					...c,
					security:
						networkMode === undefined || networkMode === null
							? undefined
							: { networkMode },
				}));
			},
			async stats() {
				const stats = now().stats ?? missing("Docker");
				return stats.map((s) => ({ ...s, at: s.at + shift }));
			},
		},
		vm: {
			async list() {
				return now().machines ?? missing("libvirt");
			},
			async stats() {
				const domains = now().domains ?? missing("libvirt");
				return domains.map((d) => ({ ...d, at: d.at + shift }));
			},
		},
		host: () => reading?.host ?? null,
		cpuCount: () => reading?.threads ?? 0,
		monotonic: () => reading?.monotonicMs ?? 0,
		off: () => ({
			...(reading?.dockerOff ? { docker: "This computer has no Docker." } : {}),
			...(reading?.vmOff
				? { libvirt: "This computer runs no virtual machines." }
				: {}),
		}),
	};
}
