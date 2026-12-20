import type { Deployment, DeployResult } from "@neo/shared";
import { Badge } from "@/components/ui/badge";
import { TRIGGER_TEXT } from "@/features/docker/StacksTable";

const ACTION_TEXT = {
	up: "Start (up)",
	down: "Take down",
	restart: "Restart",
	stop: "Stop",
	start: "Start",
	pause: "Pause",
	unpause: "Unpause",
} as const;

/** What the entry did: the deploy's trigger or the action. */
export function kindText(d: Deployment): string {
	if (d.kind === "action") return d.action ? ACTION_TEXT[d.action] : "Action";
	return d.trigger ? TRIGGER_TEXT[d.trigger] : "Deploy";
}

/** The heading of an entry: `r3 · Deploy` or `Restart`. */
export function entryTitle(d: Deployment): string {
	return d.rev !== null ? `r${d.rev} · ${kindText(d)}` : kindText(d);
}

export function StateBadge({ state }: { state: DeployResult }) {
	switch (state) {
		case "running":
			return (
				<Badge kind="info" dot>
					Running
				</Badge>
			);
		case "succeeded":
			return (
				<Badge kind="running" icon="check">
					Succeeded
				</Badge>
			);
		case "failed":
			return <Badge kind="error">Failed</Badge>;
		case "cancelled":
			return <Badge kind="neutral">Cancelled</Badge>;
		case "interrupted":
			return <Badge kind="warn">Interrupted</Badge>;
		case "needs-approval":
			return <Badge kind="warn">Needs approval</Badge>;
	}
}
