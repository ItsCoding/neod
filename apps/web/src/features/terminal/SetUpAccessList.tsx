import type { Machine, TerminalTarget } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { NavLink } from "@/components/shell/nav";
import { mayOpen } from "@/features/access/model";
import { useAccess } from "@/features/access/useAccess";
import { MachineBoxChip } from "@/features/machines/MachineBox";
import { fetchMachines, machinesKey } from "@/features/machines/queries";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import "@/components/box-chip.css";
import { useFeatures } from "@/lib/features";

/**
 * The machines that are no terminal target yet, under the targets of a new session: each with the way to its page, where the access
 * is set up with the account's password. A machine of the other box is set up the same way; one whose box is away waits for it.
 * Only with a second box (the host's target says so): with one, nothing is shown and nothing is asked.
 */
export function SetUpAccessList({
	targets,
	query,
	onLeave,
}: {
	/** What can be opened already. */
	targets: readonly TerminalTarget[] | undefined;
	/** The search of the target list, lower case. */
	query: string;
	/** A machine's page is opened from here: the dialog closes (on a phone it would stay over that page). */
	onLeave: () => void;
}) {
	const features = useFeatures();
	const levels = useAccess()?.levels;
	const on =
		targets?.some((t) => t.secondBox) === true &&
		features?.includes("terminal.vms") === true &&
		features.includes("machines") &&
		mayOpen(levels, "machines");
	const machines = useQuery({
		queryKey: machinesKey,
		queryFn: fetchMachines,
		enabled: on,
	});
	if (!on || !targets) return null;
	const enrolled = new Set(
		targets.filter((t) => t.kind === "vm").map((t) => t.id),
	);
	const rest = (machines.data ?? []).filter(
		(m) => !enrolled.has(m.name) && m.name.toLowerCase().includes(query),
	);
	return rest.length > 0 ? <Rows machines={rest} onLeave={onLeave} /> : null;
}

/** The boxes are read only when there is a row to name one on. */
function Rows({
	machines,
	onLeave,
}: {
	machines: readonly Machine[];
	onLeave: () => void;
}) {
	const boxes = useMachineBoxes();
	return (
		<fieldset className="trm-tg-grp">
			<legend className="trm-tg-h">No terminal access yet</legend>
			<ul className="trm-tg-setup">
				{machines.map((m) => (
					<li key={m.name}>
						<span className="grow">{m.name}</span>
						<MachineBoxChip machine={m} boxes={boxes} />
						{m.offline ? (
							<span className="dim t12">
								{boxes.byId.get(m.box)?.name ?? "Its box"} is away
							</span>
						) : (
							<NavLink
								href={`/machines/${encodeURIComponent(m.name)}`}
								className="btn btn-sm"
								onFollow={onLeave}
								aria-label={`Set up terminal access for ${m.name}`}
							>
								Set up
							</NavLink>
						)}
					</li>
				))}
			</ul>
		</fieldset>
	);
}
