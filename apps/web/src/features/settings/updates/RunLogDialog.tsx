import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { CodeBlock } from "@/components/ui/code-block";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { formatDateTime } from "@/features/machines/format";
import { errorText } from "@/features/settings/format";
import { KIND_LABEL, STATE_BADGE, STATE_LABEL } from "./labels";
import { useAptRun } from "./queries";

/** The log of one apt run; a run that is still going refreshes itself. */
export function RunLogDialog({
	id,
	running,
	timeZone,
	onClose,
}: {
	id: string;
	running: boolean;
	timeZone?: string;
	onClose: () => void;
}) {
	const run = useAptRun(id, running);
	const data = run.data;
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={data ? KIND_LABEL[data.kind] : "Update log"}
			subtitle={data ? formatDateTime(data.startedAt, timeZone) : undefined}
			icon="file-text"
			size="lg"
			footer={<Button onClick={onClose}>Close</Button>}
		>
			<div className="stack-16">
				{run.isError ? (
					<Banner kind="error" title="Could not load the log">
						{errorText(run.error)}
					</Banner>
				) : null}
				{!data && !run.isError ? <Skeleton kind="block" /> : null}
				{data ? (
					<>
						<div className="row g8">
							<Badge kind={STATE_BADGE[data.state]} dot>
								{STATE_LABEL[data.state]}
							</Badge>
							<span className="dim">{data.summary}</span>
						</div>
						<CodeBlock
							code={data.log === "" ? "(no output yet)" : data.log}
							title="Output of apt"
							maxHeight={360}
						/>
					</>
				) : null}
			</div>
		</Dialog>
	);
}
