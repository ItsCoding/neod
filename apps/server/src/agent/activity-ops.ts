import type {
	ActivityDriver,
	DockerDriver,
	HardwareDriver,
	MetricsDriver,
	RawHardware,
	RawSystemFacts,
	ScopeSnapshot,
	VmDriver,
} from "@neo/host";
import {
	type ACTIVITY_OPS,
	BOX_ACTIVITY_LIMITS,
	BOX_ACTIVITY_TEXT,
	BOX_TCP_SOCKETS_MAX,
	type BoxActivityReading,
	BoxContainer,
	BoxContainerStats,
	BoxDomainStats,
	BoxHardwareFacts,
	BoxHostSample,
	BoxMachine,
	type BoxPowerIssue,
	BoxRawHardware,
	BoxScope,
	BoxScopes,
	BoxSystemFacts,
	cutBoxProcs,
	NeoError,
	POWER_UNREADABLE_MESSAGE,
	PowerReadResult,
	type ProcSampleResult,
	type ProcSocketsResult,
} from "@neo/shared";
import type { AgentHelper } from "./ops.js";
import type { AgentHandlers } from "./session.js";

// `activity.read`: what a box answers the panel's rounds with. It reads with the drivers the panel uses on itself, asks its
// own neo-helper for the power counters, and cuts and cleans what it got until it fits the schema of the answer, so that one
// odd name or one long list does not cost the whole reading. A part that fails or hangs is null; the others are sent. A part
// that hangs is not started a second time while it hangs.

/** How long one part of a reading may take (the whole answer has 8 s). */
const PART_TIMEOUT_MS = 5000;
/** How long the helper gets for the process list: a little less than the answer may take. */
const HELPER_TIMEOUT_MS = 11_000;
/** A power source that will not answer soon is asked again this often, as the panel does on itself. */
const POWER_RETRY_MS = 5 * 60_000;
/** An answer is kept below this many bytes (a line is at most 1 MiB). */
const ANSWER_MAX_BYTES = 900_000;

export interface ActivityOpsDeps {
	activity: Pick<ActivityDriver, "scopes" | "facts" | "tcpSockets">;
	metrics: MetricsDriver;
	hardware: HardwareDriver;
	/** Absent on a box without Docker. */
	docker?: Pick<DockerDriver, "containers" | "stats">;
	/** Whether Docker is on this box (NEO_DOCKER and its socket); default: yes when there is a driver. */
	dockerThere?: () => Promise<boolean>;
	/** Absent on a box without libvirt. */
	vm?: Pick<VmDriver, "list" | "stats">;
	/** The box's neo-helper, asked for `power.read`. */
	helper?: AgentHelper;
	threads(): number;
	uptime(): number;
	now(): number;
	/** Never steps (`performance.now`): the panel measures the rates of a box by it. */
	monotonic(): number;
	partTimeoutMs?: number;
}

type PowerAnswer =
	{ ok: true; result: PowerReadResult } | { ok: false; issue: BoxPowerIssue };

type ActivityHandlers = Pick<
	AgentHandlers<typeof ACTIVITY_OPS>,
	keyof typeof ACTIVITY_OPS
>;

const clean = (text: string, max: number): string =>
	text.replace(/\p{Cc}/gu, "?").slice(0, max);
const cleanOrNull = (
	text: string | null | undefined,
	max: number,
): string | null => (text ? clean(text, max) : null);

interface Schema<T> {
	safeParse(value: unknown): { success: true; data: T } | { success: false };
}

const only = <T>(schema: Schema<T>, value: unknown): T | null => {
	const parsed = schema.safeParse(value);
	return parsed.success ? parsed.data : null;
};

/** The items that fit their schema, and no more than `max` of them. */
function each<T>(
	schema: Schema<T>,
	items: readonly unknown[],
	max: number,
): T[] {
	const out: T[] = [];
	for (const item of items) {
		if (out.length >= max) break;
		const parsed = schema.safeParse(item);
		if (parsed.success) out.push(parsed.data);
	}
	return out;
}

function scopesOf(snapshot: ScopeSnapshot): BoxScopes | null {
	return only(BoxScopes, {
		...snapshot,
		reason: cleanOrNull(snapshot.reason, BOX_ACTIVITY_TEXT.reason),
		scopes: each(BoxScope, snapshot.scopes, BOX_ACTIVITY_LIMITS.scopes),
	});
}

function hardwareOf(raw: RawHardware): BoxRawHardware | null {
	const { label, mount, short, reason, id } = BOX_ACTIVITY_TEXT;
	const limits = BOX_ACTIVITY_LIMITS;
	return only(BoxRawHardware, {
		...raw,
		threads: raw.threads.slice(0, limits.threads),
		temps: raw.temps.slice(0, limits.temps).map((t) => ({
			...t,
			chip: clean(t.chip, label),
			label: clean(t.label, label),
		})),
		disks: raw.disks
			.slice(0, limits.disks)
			.map((d) => ({ ...d, name: clean(d.name, id) })),
		nfs: raw.nfs.slice(0, limits.nfs).map((n) => ({
			...n,
			name: clean(n.name, id),
			...(n.also
				? { also: n.also.slice(0, limits.also).map((a) => clean(a, mount)) }
				: {}),
		})),
		sources: Object.fromEntries(
			Object.entries(raw.sources)
				.slice(0, limits.sources)
				.map(([source, status]) => [
					clean(source, short),
					{ ok: status.ok, reason: cleanOrNull(status.reason, reason) },
				]),
		),
	});
}

function factsOf(raw: RawSystemFacts): BoxSystemFacts | null {
	const { name, label, short, mount } = BOX_ACTIVITY_TEXT;
	const limits = BOX_ACTIVITY_LIMITS;
	return only(BoxSystemFacts, {
		...raw,
		// a mount point that is cut would name another folder: it is left out instead
		mounts: raw.mounts
			.filter((m) => m.mount.length <= mount)
			.slice(0, limits.mounts)
			.map((m) => ({
				...m,
				mount: clean(m.mount, mount),
				fstype: clean(m.fstype, short),
			})),
		sensors: raw.sensors.slice(0, limits.sensors).map((s) => ({
			...s,
			chip: clean(s.chip, label),
			label: clean(s.label, label),
		})),
		failedUnits: {
			known: raw.failedUnits.known,
			units: raw.failedUnits.units.slice(0, limits.failedUnits).map((u) => ({
				unit: clean(u.unit, name),
				description: clean(u.description, name),
			})),
		},
	});
}

/** Cuts the longest lists in half until the answer fits its line. A healthy box never gets here. */
function fit(reading: BoxActivityReading): BoxActivityReading {
	const out = { ...reading };
	while (Buffer.byteLength(JSON.stringify(out)) > ANSWER_MAX_BYTES) {
		const lists = [
			out.scopes?.scopes.length ?? 0,
			out.containers?.length ?? 0,
			out.machines?.length ?? 0,
		];
		const longest = lists.indexOf(Math.max(...lists));
		if ((lists[longest] ?? 0) === 0) break;
		const half = Math.floor((lists[longest] as number) / 2);
		if (longest === 0 && out.scopes)
			out.scopes = { ...out.scopes, scopes: out.scopes.scopes.slice(0, half) };
		else if (longest === 1) {
			out.containers = out.containers?.slice(0, half) ?? null;
			out.stats = out.stats?.slice(0, half) ?? null;
		} else {
			out.machines = out.machines?.slice(0, half) ?? null;
			out.domains = out.domains?.slice(0, half) ?? null;
		}
	}
	return out;
}

/**
 * The process list, cleaned and cut to the line: of too many, the ones that used the most CPU time stay (a choice that
 * does not change from one look to the next), and the list says that it is cut.
 */
function procsOf(sample: ProcSampleResult): ProcSampleResult {
	const cut = cutBoxProcs(sample);
	const out: ProcSampleResult = {
		...cut,
		processes: cut.processes.map((p) => ({
			...p,
			name: clean(p.name, 64),
		})),
		details: cut.details.map((d) => ({
			...d,
			user: clean(d.user, 32),
			command: clean(d.command, 200),
			brief: clean(d.brief, 80),
			scope: { ...d.scope, name: clean(d.scope.name, 100) },
		})),
	};
	while (
		out.processes.length > 0 &&
		Buffer.byteLength(JSON.stringify(out)) > ANSWER_MAX_BYTES
	) {
		const keep = new Set(
			[...out.processes]
				.sort((a, b) => b.ticks - a.ticks || a.pid - b.pid)
				.slice(0, Math.floor(out.processes.length * 0.8)),
		);
		out.processes = out.processes.filter((p) => keep.has(p));
		out.truncated = true;
	}
	return out;
}

function powerIssueOf(error: unknown): BoxPowerIssue {
	if (error instanceof NeoError) {
		if (error.code === "INVALID") return "old";
		if (error.message === POWER_UNREADABLE_MESSAGE) return "unreadable";
		// the client's own text for a socket nobody listens on (packages/host/src/helper-client.ts)
		if (
			error.code === "UNAVAILABLE" &&
			/^neo-helper is not running/.test(error.message)
		)
			return "no-helper";
	}
	return "failed";
}

export function createActivityHandlers(
	deps: ActivityOpsDeps | undefined,
): ActivityHandlers {
	if (!deps) {
		const none = async (): Promise<never> => {
			throw new NeoError(
				"UNAVAILABLE",
				"The live values are not available here",
			);
		};
		return {
			"activity.read": none,
			"activity.procs": none,
			"activity.sockets": none,
			"activity.tcp": none,
		};
	}
	const partTimeoutMs = deps.partTimeoutMs ?? PART_TIMEOUT_MS;
	const running = new Set<string>();

	/** One part of a reading: null when it fails, takes too long, or the one before has not come back. */
	async function part<T>(
		name: string,
		read: () => Promise<T>,
	): Promise<T | null> {
		if (running.has(name)) return null;
		running.add(name);
		const work = (async () => {
			try {
				return await read();
			} catch {
				return null;
			} finally {
				running.delete(name);
			}
		})();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<null>((resolve) => {
			timer = setTimeout(() => resolve(null), partTimeoutMs);
		});
		try {
			return await Promise.race([work, late]);
		} finally {
			clearTimeout(timer);
		}
	}

	/** One question of a sort at a time: a second one while the first is still being read is refused. */
	async function one<T>(name: string, read: () => Promise<T>): Promise<T> {
		if (running.has(name))
			throw new NeoError("UNAVAILABLE", "The box is still reading that");
		running.add(name);
		try {
			return await read();
		} finally {
			running.delete(name);
		}
	}

	/** An operation of the box's neo-helper; what it throws says nothing but its kind. */
	async function ofHelper(op: string, args: unknown): Promise<unknown> {
		const helper = deps?.helper;
		if (!helper)
			throw new NeoError("UNAVAILABLE", "This box has no neo-helper");
		try {
			return await helper.call(op, args, {
				signal: AbortSignal.timeout(HELPER_TIMEOUT_MS),
			});
		} catch (error) {
			// an older helper is told apart, so that the panel can say "update first"
			if (error instanceof NeoError && error.code === "INVALID")
				throw new NeoError("INVALID", "Unknown operation");
			throw new NeoError("UNAVAILABLE", "The neo-helper did not answer");
		}
	}

	/** What the helper said last when it will not say otherwise soon, and when to ask again. */
	let settled: {
		until: number;
		power: PowerReadResult | null;
		issue: BoxPowerIssue | null;
	} | null = null;

	async function readPower(): Promise<{
		power: PowerReadResult | null;
		powerIssue: BoxPowerIssue | null;
	}> {
		const helper = deps?.helper;
		if (!helper) return { power: null, powerIssue: "no-helper" };
		if (settled && deps.now() < settled.until)
			return { power: settled.power, powerIssue: settled.issue };
		settled = null;
		const keep = (
			power: PowerReadResult | null,
			issue: BoxPowerIssue | null,
		) => {
			settled = { until: deps.now() + POWER_RETRY_MS, power, issue };
			return { power, powerIssue: issue };
		};
		const answer = await part("power", async (): Promise<PowerAnswer> => {
			try {
				const result = await helper.call(
					"power.read",
					{},
					{ signal: AbortSignal.timeout(partTimeoutMs) },
				);
				return { ok: true, result: PowerReadResult.parse(result) };
			} catch (error) {
				return { ok: false, issue: powerIssueOf(error) };
			}
		});
		if (!answer) return { power: null, powerIssue: "failed" };
		if (!answer.ok)
			return answer.issue === "failed"
				? { power: null, powerIssue: "failed" }
				: keep(null, answer.issue);
		return answer.result.domains.length === 0
			? keep(answer.result, null)
			: { power: answer.result, powerIssue: null };
	}

	return {
		"activity.procs": async (args) =>
			await one("procs", async () =>
				procsOf((await ofHelper("proc.sample", args)) as ProcSampleResult),
			),
		"activity.sockets": async (args) =>
			await one(
				"sockets",
				async () => (await ofHelper("proc.sockets", args)) as ProcSocketsResult,
			),
		"activity.tcp": async () =>
			await one("tcp", async () => {
				// no NAS addresses: the panel mounts no shares on a box
				const listing = await deps.activity.tcpSockets([]);
				return {
					sockets: listing.sockets.slice(0, BOX_TCP_SOCKETS_MAX),
					truncated:
						listing.truncated || listing.sockets.length > BOX_TCP_SOCKETS_MAX,
				};
			}),
		async "activity.read"({ facts }) {
			const at = deps.now();
			const monotonicMs = deps.monotonic();
			const { docker, vm } = deps;
			const hasDocker =
				docker !== undefined &&
				(deps.dockerThere ? await deps.dockerThere() : true);
			// A part's own time is by the box's wall clock, which may be set while it is read. The panel moves every time
			// onto the monotonic clock (`monotonicMs - at`), so each is restated from how long after the start its call
			// began, plus where in the call its driver read (libvirt at the start, Docker at the end): a rate is counted
			// over what lies between two readings, not over how long the calls took. A clock set meanwhile leaves that
			// place between the start and the end of the call.
			const dated = async <T>(read: () => Promise<T>) => {
				const began = deps.monotonic();
				const wall = deps.now();
				const value = await read();
				const took = deps.monotonic() - began;
				const when = (own: number) =>
					Math.round(
						at +
							(began - monotonicMs) +
							Math.min(took, Math.max(0, own - wall)),
					);
				return { value, when };
			};
			const one = async <T extends { at: number }>(
				read: () => Promise<T>,
			): Promise<T> => {
				const { value, when } = await dated(read);
				return { ...value, at: when(value.at) };
			};
			const all = async <T extends { at: number }>(
				read: () => Promise<T[]>,
			): Promise<T[]> => {
				const { value, when } = await dated(read);
				return value.map((v) => ({ ...v, at: when(v.at) }));
			};
			const [
				host,
				scopes,
				hardware,
				power,
				containers,
				stats,
				machines,
				domains,
				systemFacts,
				hardwareFacts,
			] = await Promise.all([
				part("host", () => deps.metrics.sample()),
				part("scopes", () => one(() => deps.activity.scopes())),
				part("hardware", () => one(() => deps.hardware.read())),
				readPower(),
				hasDocker
					? part("containers", () => docker.containers({ all: false }))
					: null,
				hasDocker ? part("stats", () => all(() => docker.stats())) : null,
				vm ? part("machines", () => vm.list()) : null,
				vm ? part("domains", () => all(() => vm.stats())) : null,
				facts ? part("facts", () => deps.activity.facts()) : null,
				facts ? part("hardwareFacts", () => deps.hardware.facts()) : null,
			]);
			const { name, model, short } = BOX_ACTIVITY_TEXT;
			const limits = BOX_ACTIVITY_LIMITS;
			return fit({
				at,
				monotonicMs,
				uptimeSeconds: Math.max(0, deps.uptime()),
				threads: Math.min(4096, Math.max(1, deps.threads())),
				host: host && only(BoxHostSample, host),
				scopes: scopes && scopesOf(scopes),
				hardware: hardware && hardwareOf(hardware),
				...power,
				dockerOff: !hasDocker,
				containers:
					containers &&
					each(
						BoxContainer,
						containers.map((c) => ({
							id: c.id,
							name: clean(c.name, name),
							stack: cleanOrNull(c.stack, name),
							project: cleanOrNull(c.project, name),
							service: cleanOrNull(c.service, name),
							state: c.state,
							networkMode: cleanOrNull(c.security?.networkMode, name),
						})),
						limits.containers,
					),
				stats: stats && each(BoxContainerStats, stats, limits.containers),
				vmOff: !vm,
				machines:
					machines &&
					each(
						BoxMachine,
						machines.map((m) => ({ ...m, name: clean(m.name, name) })),
						limits.machines,
					),
				domains: domains && each(BoxDomainStats, domains, limits.machines),
				...(facts
					? {
							facts: systemFacts && factsOf(systemFacts),
							hardwareFacts:
								hardwareFacts &&
								only(BoxHardwareFacts, {
									...hardwareFacts,
									pstateMode: cleanOrNull(hardwareFacts.pstateMode, short),
									governor: cleanOrNull(hardwareFacts.governor, short),
									boost: cleanOrNull(hardwareFacts.boost, short),
									energyProfile: cleanOrNull(
										hardwareFacts.energyProfile,
										short,
									),
									cpuModel: cleanOrNull(hardwareFacts.cpuModel, model),
								}),
						}
					: {}),
			});
		},
	};
}
