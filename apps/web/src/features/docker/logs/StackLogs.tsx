import type { StackDetail } from "@neo/shared";
import { Card } from "@/components/ui/card";
import { Empty } from "@/components/ui/empty";
import { LogView, stackLogStatus } from "@/features/docker/logs/LogView";
import { stackBox } from "@/features/docker/stack-box";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { formatTime } from "@/lib/format";

/** The Logs tab of a stack: the stream, or why there is none while its box is away. */
export function StackLogs({ stack }: { stack: StackDetail }) {
	const boxes = useMachineBoxes(stack.box !== undefined);
	const far = stackBox(stack, boxes);
	if (far?.away)
		return (
			<Card>
				<Empty
					icon="file-text"
					title={`Logs come back when ${far.name} is online.`}
					text={
						far.box?.link === "offline" && stack.offlineSince !== undefined
							? `${far.name} is offline since ${formatTime(stack.offlineSince)}. The lines it had before are not kept here.`
							: far.away
					}
				/>
			</Card>
		);
	return (
		<LogView
			source={{ stack: stack.name }}
			containers={stack.containerList}
			title={far ? `${stack.name} on ${far.name}` : stack.name}
			status={stackLogStatus(stack)}
		/>
	);
}
