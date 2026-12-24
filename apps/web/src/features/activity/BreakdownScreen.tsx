import "./activity.css";
import type { ActivityRow } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import type { StatusKind } from "@/components/ui/status-dot";
import { Tile } from "@/components/ui/table";
import { MachineTile } from "@/features/machines/MachineBox";
import { fetchMachines, machinesKey } from "@/features/machines/queries";
import { useMachineColourByName } from "@/features/machines/useMachineColours";
import { HeroCard } from "@/features/native/HeroCard";
import { useScreen } from "@/features/native/ScreenChrome";
import { useFeatures } from "@/lib/features";
import { ActivityBreakdown } from "./ActivityBreakdown";
import { bytes, percent, rate } from "./format";
import { useActivityLive } from "./useActivity";

type Kind = "stack" | "vm";

const KIND = {
	stack: {
		noun: "Stack",
		tab: { label: "Containers", href: "/activity/containers" },
		icon: "layers",
		owner: { feature: "docker", app: "Docker" },
		ownerHref: (name: string) => `/docker/${encodeURIComponent(name)}`,
	},
	vm: {
		noun: "Machine",
		tab: { label: "Machines", href: "/activity/vms" },
		icon: "monitor",
		owner: { feature: "machines", app: "Machines" },
		ownerHref: (name: string) => `/machines/${encodeURIComponent(name)}`,
	},
} as const;

/** The state a stack shows: a container that keeps restarting or is paused says so, else it runs while any container does. */
function stackState(containers: readonly ActivityRow[]): {
	label: string;
	kind: StatusKind;
} | null {
	const states = containers.map((c) => c.state);
	if (states.includes("restarting"))
		return { label: "Restarting", kind: "warn" };
	if (states.includes("running")) return { label: "Running", kind: "running" };
	if (states.includes("paused")) return { label: "Paused", kind: "warn" };
	return null;
}

function vmState(
	state: string | null,
): { label: string; kind: StatusKind } | null {
	if (state === "running") return { label: "Running", kind: "running" };
	if (state === "paused") return { label: "Paused", kind: "warn" };
	if (state === "restarting") return { label: "Restarting", kind: "warn" };
	return null;
}

/**
 * The screen of one stack or machine inside Activity (`/activity/containers/<stack>`, `/activity/vms/<machine>`): a hero with its
 * numbers right now and a way to its own page, then the saved share of the host and its events (`ActivityBreakdown`).
 * A machine is told by its name in the address; the history is kept under its id, which the running rows or the machine list know.
 */
export function BreakdownScreen({ kind, name }: { kind: Kind; name: string }) {
	const features = useFeatures();
	const on = features?.includes("activity") === true;
	const live = useActivityLive(on);
	const spec = KIND[kind];
	const machines = useQuery({
		queryKey: machinesKey,
		queryFn: fetchMachines,
		enabled: kind === "vm" && features?.includes("machines") === true,
	});
	const colourOf = useMachineColourByName(kind === "vm" && on);
	useScreen({ title: name, subtitle: spec.noun });

	if (!features) return <Skeleton lines={4} />;
	if (!on)
		return (
			<Empty
				icon="activity"
				title="Activity is switched off"
				text="Add activity to NEO_FEATURES in /etc/neo/neo.env and restart neod to turn it on."
			/>
		);

	const rows = live.latest?.rows ?? [];
	const containers =
		kind === "stack"
			? rows.filter((r) => r.kind === "container" && r.stack === name)
			: [];
	const own =
		kind === "stack"
			? rows.find((r) => r.kind === "stack" && r.key === name)
			: rows.find((r) => r.kind === "vm" && r.name === name);
	const key =
		kind === "stack"
			? name
			: (own?.key ?? machines.data?.find((m) => m.name === name)?.id);
	const state =
		kind === "stack" ? stackState(containers) : vmState(own?.state ?? null);

	if (key === undefined) {
		// A machine id is known from the first round or the list: until then, wait; after, it is not here.
		return live.latest &&
			(machines.isFetched || machines.fetchStatus === "idle") ? (
			<Empty
				icon="monitor"
				title="No such machine"
				text={`${name} is neither running nor in the list of machines.`}
			/>
		) : (
			<Skeleton lines={4} />
		);
	}

	return (
		<div className="act act-breakdown">
			<HeroCard
				back={spec.tab}
				tile={
					kind === "vm" ? (
						<MachineTile icon={spec.icon} colour={colourOf(name)} lg />
					) : (
						<Tile icon={spec.icon} lg />
					)
				}
				title={name}
				badges={
					state ? (
						<Badge kind={state.kind} dot>
							{state.label}
						</Badge>
					) : undefined
				}
				sub={spec.noun}
				facts={
					own
						? [
								{ label: "CPU", value: percent(own.cpuPct) },
								{ label: "Memory", value: bytes(own.memBytes) },
								{
									label: "Disk I/O",
									value: rate(own.ioReadBps + own.ioWriteBps),
								},
								{
									label: "Network",
									value: rate(own.netRxBps + own.netTxBps),
								},
							]
						: undefined
				}
				actions={
					features.includes(spec.owner.feature) ? (
						<Button variant="secondary" icon="arrow-right" asChild>
							<a href={spec.ownerHref(name)}>Open in {spec.owner.app}</a>
						</Button>
					) : undefined
				}
			/>
			<ActivityBreakdown subject={{ kind, key }} label={name} />
		</div>
	);
}
