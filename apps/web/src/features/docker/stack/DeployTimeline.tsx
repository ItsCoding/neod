import type { Revision } from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { formatDuration, formatWhen } from "@/features/docker/format";
import { TRIGGER_TEXT } from "@/features/docker/StacksTable";
import { RollbackDialog } from "@/features/docker/stack/RollbackDialog";

/** The newest revisions with "Rollback to this". */
export function DeployTimeline({
	name,
	revisions,
	timeZone,
}: {
	name: string;
	revisions: Revision[];
	timeZone?: string;
}) {
	const [all, setAll] = useState(false);
	const [rolling, setRolling] = useState<Revision | null>(null);
	const shown = all ? revisions : revisions.slice(0, 4);
	return (
		<>
			<Card
				title="Deployments"
				subtitle={`${revisions.length} revision${revisions.length === 1 ? "" : "s"}`}
				flush
				actions={
					revisions.length > 4 ? (
						<Button size="sm" variant="ghost" onClick={() => setAll(!all)}>
							{all ? "Show fewer" : "Show all"}
						</Button>
					) : null
				}
			>
				<ol className="dkr-tl">
					{shown.map((r, i) => (
						<li
							key={r.rev}
							className={`${i === 0 ? "is-cur " : ""}r-${r.result}`}
						>
							<i className="dkr-tl-dot" />
							<div className="dkr-tl-b">
								<div className="dkr-tl-t">
									<span className="mono rev">r{r.rev}</span>
									<b>{r.message}</b>
									{i === 0 ? (
										<Badge kind="info" sq>
											current
										</Badge>
									) : null}
								</div>
								<div className="dkr-tl-m">
									{TRIGGER_TEXT[r.trigger]}
									{r.commit ? (
										<>
											{" · "}
											<span className="mono">{r.commit}</span>
										</>
									) : null}
									{" · "}
									{formatWhen(r.at, Date.now(), timeZone)}
									{" · "}
									{formatDuration(r.durationMs)}
								</div>
								{r.note ? (
									<div className="dkr-tl-n">
										<Icon name="alert-triangle" size="xs" />
										{r.note}
									</div>
								) : null}
								{i > 0 ? (
									<div className="dkr-tl-a">
										<Button
											size="sm"
											variant="ghost"
											icon="undo"
											onClick={() => setRolling(r)}
										>
											Rollback to this
										</Button>
									</div>
								) : null}
							</div>
						</li>
					))}
				</ol>
			</Card>
			{rolling ? (
				<RollbackDialog
					name={name}
					revision={rolling}
					timeZone={timeZone}
					onClose={() => setRolling(null)}
				/>
			) : null}
		</>
	);
}
