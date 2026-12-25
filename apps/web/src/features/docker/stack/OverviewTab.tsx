import {
	BOX_TEXT,
	type Container,
	type StackDetail,
	type LogLine as WireLine,
} from "@neo/shared";
import { useState } from "react";
import { BoxNote } from "@/components/BoxNote";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { type LogLevel, LogViewer } from "@/components/ui/log-viewer";
import { ActivityBreakdown } from "@/features/activity/ActivityBreakdown";
import { formatUp, isAway, stackHref } from "@/features/docker/format";
import { useRevisions } from "@/features/docker/queries";
import { ContainersTable } from "@/features/docker/stack/ContainersTable";
import { DeployDialog } from "@/features/docker/stack/DeployDialog";
import { DeployTimeline } from "@/features/docker/stack/DeployTimeline";
import { ResourceCharts } from "@/features/docker/stack/ResourceCharts";
import { RollbackDialog } from "@/features/docker/stack/RollbackDialog";
import { stackBox, useCutOff } from "@/features/docker/stack-box";
import { useLogStream } from "@/features/docker/useLogStream";
import { useStackAction } from "@/features/docker/useStacks";
import { AwayBoxes } from "@/features/machines/MachineBox";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { AutoUpdateLine } from "@/features/maintenance/autoupdate/AutoUpdateLine";
import { NotesAtThing } from "@/features/notes/at-thing/NotesAtThing";
import { formatTime } from "@/lib/format";
import { useHostInfo } from "@/lib/host";

const LEVELS: Record<string, LogLevel> = {
	debug: "DEBUG",
	info: "INFO",
	warn: "WARN",
	error: "ERROR",
};

const clock = (at: number, timeZone?: string) => formatTime(at, timeZone, true);

const toViewerLine = (l: WireLine, timeZone?: string) => ({
	t: clock(l.at, timeZone),
	level: LEVELS[l.level ?? "info"] ?? "INFO",
	msg: `${l.service ? `${l.service} ` : ""}${l.text}`,
});

function Stat({
	k,
	v,
	sub,
	tone,
}: {
	k: string;
	v: React.ReactNode;
	sub: string;
	tone?: "bad";
}) {
	return (
		<div className={`dkr-stat${tone ? ` is-${tone}` : ""}`}>
			<span>{k}</span>
			<b>{v}</b>
			<em>{sub}</em>
		</div>
	);
}

function StatsStrip({
	stack,
	host,
}: {
	stack: StackDetail;
	/** What the CPU share is of: "the host", or the other box. */
	host: string;
}) {
	const cs = stack.containerList;
	const healthy = cs.filter((c) => c.health === "healthy").length;
	const unhealthy = cs.filter((c) => c.health === "unhealthy").length;
	const down = cs.filter((c) => c.state === "exited").length;
	const restarts = cs.reduce((n, c) => n + c.restartCount, 0);
	const { up, total } = stack.containers;
	const stopped = stack.state === "stopped";
	const cpu = stack.cpuPercent;
	const mem = stack.memoryBytes;
	if (isAway(stack))
		return (
			<div className="dkr-stats">
				<Stat
					k="Containers"
					v={
						<>
							—<small> / {total} up</small>
						</>
					}
					sub="not known"
				/>
				{["Health", "CPU", "Memory", "Restarts"].map((k) => (
					<Stat key={k} k={k} v="—" sub="not known" />
				))}
			</div>
		);
	return (
		<div className="dkr-stats">
			<Stat
				k="Containers"
				v={
					<>
						{up}
						<small> / {total} up</small>
					</>
				}
				sub={down ? `${down} stopped` : "all running"}
				tone={up === total || stopped ? undefined : "bad"}
			/>
			<Stat
				k="Health"
				v={
					<>
						{healthy}
						<small> healthy</small>
					</>
				}
				sub={
					unhealthy
						? `${unhealthy} unhealthy`
						: `${cs.filter((c) => !c.health).length} without a healthcheck`
				}
				tone={unhealthy ? "bad" : undefined}
			/>
			<Stat
				k="CPU"
				v={
					cpu === null ? (
						"—"
					) : (
						<>
							{cpu < 1 ? "<1" : Math.round(cpu * 10) / 10}
							<small> %</small>
						</>
					)
				}
				sub={cpu === null ? "not running" : `of ${host}`}
			/>
			<Stat
				k="Memory"
				v={
					mem === null ? (
						"—"
					) : (
						<>
							{(mem / 1e9).toFixed(1)}
							<small> GB</small>
						</>
					)
				}
				sub={mem === null ? "not running" : `across ${up} containers`}
			/>
			<Stat
				k="Restarts"
				v={restarts}
				sub={restarts ? "since the containers started" : "none"}
				tone={restarts ? "bad" : undefined}
			/>
		</div>
	);
}

/** The crash-loop card: which container, the last log lines, a likely cause when a dependency died. */
function CrashCallout({
	stack,
	timeZone,
	onRollback,
}: {
	stack: StackDetail;
	timeZone?: string;
	onRollback: (rev: number) => void;
}) {
	const act = useStackAction();
	const looping = stack.containerList.find((c) => c.state === "restarting");
	const { lines } = useLogStream({
		stack: stack.name,
		containers: looping ? [looping.id] : undefined,
		tail: 6,
	});
	const revisions = useRevisions(stack.name);
	if (!looping) return null;
	const dependency = stack.containerList.find(
		(c): c is Container => c.state === "exited" && Boolean(c.exitCode),
	);
	const previous = revisions.data?.find(
		(r, i) => i > 0 && r.result === "succeeded",
	);
	const restarting = stack.busy?.op === "restart";
	return (
		<section className="card card-bad dkr-callout" aria-label="Crash loop">
			<div className="dkr-callout-h">
				<span className="dkr-alert-ic">
					<Icon name="alert-triangle" />
				</span>
				<div className="grow">
					<h2>{looping.name} is crash looping</h2>
					<p>
						Exited with code <b>{looping.exitCode ?? 1}</b> · restarted{" "}
						<b>{stack.restarts10m}× in 10 min</b>
						{looping.startedAt
							? ` · last start ${formatUp(looping.startedAt)} ago`
							: ""}
					</p>
				</div>
				<Button
					variant="primary"
					icon="restart"
					loading={restarting}
					disabled={stack.busy !== null}
					onClick={() => void act(stack.name, "restart")}
				>
					{restarting ? "Restarting…" : "Restart stack"}
				</Button>
			</div>
			<div className="dkr-callout-b">
				<div className="min0">
					<LogViewer
						title={looping.name}
						sub={`last ${lines.slice(-6).length} lines`}
						lines={lines.slice(-6).map((l) => toViewerLine(l, timeZone))}
						follow={false}
						height={150}
					/>
					<div className="row g8 mt8 wrap-f">
						<Button size="sm" icon="file-text" asChild>
							<NavLink href={stackHref(stack.name, "logs")}>
								View full logs
							</NavLink>
						</Button>
						<Button size="sm" icon="file-text" asChild>
							<NavLink href={stackHref(stack.name, "compose")}>
								Open compose
							</NavLink>
						</Button>
						{previous ? (
							<Button
								size="sm"
								icon="undo"
								onClick={() => onRollback(previous.rev)}
							>
								Roll back to r{previous.rev}
							</Button>
						) : null}
					</div>
				</div>
				<div className="dkr-fix">
					<b>
						<Icon name="zap" size="sm" />
						{dependency ? "Likely cause" : "What to check"}
					</b>
					{dependency ? (
						<p>
							<code>{dependency.name}</code> exited with code{" "}
							<b>{dependency.exitCode}</b>, so <code>{looping.name}</code>{" "}
							cannot reach what it depends on.
						</p>
					) : (
						<p>
							The container keeps stopping after it starts. The last lines of
							its log usually say why.
						</p>
					)}
					<b>
						<Icon name="check-circle" size="sm" />
						Suggested fix
					</b>
					<ul>
						<li>
							Read the log lines on the left, then fix the compose file or the
							environment and redeploy.
						</li>
						{dependency ? (
							<li>
								Give <code>{dependency.service ?? dependency.name}</code> a{" "}
								<code>healthcheck</code> and make the app wait with{" "}
								<code>depends_on: condition: service_healthy</code>.
							</li>
						) : null}
					</ul>
				</div>
			</div>
		</section>
	);
}

/** What a stack on another box says above its figures: its box is away, its deploy was cut off, it is not backed up. */
function BoxNotes({
	stack,
	onRollback,
}: {
	stack: StackDetail;
	onRollback: (rev: number) => void;
}) {
	const boxes = useMachineBoxes();
	const far = stackBox(stack, boxes);
	const cut = useCutOff(stack, boxes);
	const revisions = useRevisions(stack.name);
	const [deploying, setDeploying] = useState(false);
	const good = revisions.data?.find((r) => r.result === "succeeded");
	if (!far) return null;
	return (
		<div className="bx-away">
			{isAway(stack) ? (
				<AwayBoxes entries={[stack]} boxes={boxes}>
					{(box) => (
						<>
							This stack is shown the way it was. You cannot start, stop or open
							it until {box.name} is back. You can still edit its compose file
							and environment.
						</>
					)}
				</AwayBoxes>
			) : null}
			{cut ? (
				<Banner
					kind="warn"
					title={cut.title}
					action={
						<div className="dkr-alert-a">
							{good ? (
								<Button
									size="sm"
									icon="undo"
									onClick={() => onRollback(good.rev)}
								>
									Roll back to r{good.rev}
								</Button>
							) : null}
							<Button
								size="sm"
								variant="primary"
								icon="rocket"
								onClick={() => setDeploying(true)}
							>
								Deploy again
							</Button>
						</div>
					}
				>
					Nothing was retried. Deploy again, or roll back to the last good
					version.
				</Banner>
			) : null}
			<BoxNote icon="archive">
				<b>Not backed up.</b> {BOX_TEXT.notBackedUp(far.name, far.thisName)}
			</BoxNote>
			{deploying ? (
				<DeployDialog name={stack.name} open onOpenChange={setDeploying} />
			) : null}
		</div>
	);
}

export function OverviewTab({ stack }: { stack: StackDetail }) {
	const boxes = useMachineBoxes(stack.box !== undefined);
	const far = stackBox(stack, boxes);
	const timeZone = useHostInfo().data?.timeZone;
	const revisions = useRevisions(stack.name);
	const [rolling, setRolling] = useState<number | null>(null);
	const rollingRevision = revisions.data?.find((r) => r.rev === rolling);
	return (
		<>
			{stack.box ? (
				<BoxNotes stack={stack} onRollback={(rev) => setRolling(rev)} />
			) : null}
			{isAway(stack) ? null : (
				<CrashCallout
					stack={stack}
					timeZone={timeZone}
					onRollback={(rev) => setRolling(rev)}
				/>
			)}
			{far ? null : <AutoUpdateLine kind="stack" itemRef={stack.id} />}
			<StatsStrip stack={stack} host={far?.name ?? "the host"} />
			<div className="dkr-sec-h">
				<h2>
					Containers <span className="count">{stack.containerList.length}</span>
				</h2>
			</div>
			<ContainersTable stack={stack} />
			<div className="dkr-ov-grid">
				{far ? null : <ResourceCharts stack={stack} timeZone={timeZone} />}
				<DeployTimeline
					name={stack.name}
					revisions={revisions.data ?? []}
					timeZone={timeZone}
				/>
			</div>
			{far ? (
				<div className="mt12">
					<BoxNote>
						History charts for CPU and memory are not shown for apps on{" "}
						{far.name} yet.
					</BoxNote>
				</div>
			) : (
				<ActivityBreakdown
					subject={{ kind: "stack", key: stack.name }}
					label={stack.name}
				/>
			)}
			<NotesAtThing id={stack.id} kind="stack" />
			{rollingRevision ? (
				<RollbackDialog
					name={stack.name}
					revision={rollingRevision}
					timeZone={timeZone}
					onClose={() => setRolling(null)}
				/>
			) : null}
		</>
	);
}
