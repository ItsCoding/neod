import "../docker.css";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { RetryButton } from "@/components/ui/retry-button";
import { awayReason, boxName, boxOf } from "@/features/docker/boxes";
import { ContainerHero } from "@/features/docker/logs/ContainerHero";
import { LogView } from "@/features/docker/logs/LogView";
import { useContainers } from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";

/**
 * The logs of one container, stack or not (`/docker/containers/<id>/logs`). The container comes from the list the
 * Containers page uses, so the page shows what the list shows.
 */
export function ContainerLogsPage({ id }: { id: string }) {
	const containers = useContainers();
	const boxes = useMachineBoxes();

	if (containers.isError) {
		return (
			<Banner
				kind="error"
				title="Could not load the container"
				action={<RetryButton onClick={() => void containers.refetch()} />}
			>
				{messageOf(containers.error, "The host did not answer.")}
			</Banner>
		);
	}
	if (!containers.data) {
		return <Skeleton kind="rows" lines={2} />;
	}

	const container = containers.data.find(
		(c) => c.id === id || (id.length >= 12 && c.id.startsWith(id)),
	);
	if (!container) {
		return (
			<Card>
				<Empty
					icon="layers"
					title="No such container"
					text="It may have been removed, or the link is old."
					actions={
						<Button variant="primary" icon="arrow-left" asChild>
							<NavLink href="/docker/containers">All containers</NavLink>
						</Button>
					}
				/>
			</Card>
		);
	}
	const away = awayReason(container, boxes);
	// a box that is online may still not have answered for the list
	const online = boxes.byId.get(boxOf(container))?.link === "online";
	return (
		<>
			<ContainerHero container={container} boxes={boxes} away={away} />
			{away ? (
				<Banner kind="warn">
					Logs come back when {boxName(container, boxes)}{" "}
					{online ? "answers again" : "is online"}.
				</Banner>
			) : (
				<LogView
					source={{ containers: [container.id] }}
					containers={[container]}
					title={container.name}
				/>
			)}
		</>
	);
}
