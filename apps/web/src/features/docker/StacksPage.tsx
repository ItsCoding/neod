import { type ImageInfo, isLocalImageRef, type Stack } from "@neo/shared";
import { useMemo, useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Chip } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Input } from "@/components/ui/fields";
import { RetryButton } from "@/components/ui/retry-button";
import { Segmented } from "@/components/ui/segmented";
import { DockerBoxFilter, useBoxFilter } from "@/features/docker/boxes";
import { useDockerData } from "@/features/docker/DockerLayout";
import {
	isAway,
	isCutOff,
	needsAttention,
	stackHref,
} from "@/features/docker/format";
import { useImages } from "@/features/docker/queries";
import { StackCards } from "@/features/docker/StackCards";
import { useStackMenu } from "@/features/docker/StackMenu";
import { StacksTable } from "@/features/docker/StacksTable";
import { onStackBox, useCutOff } from "@/features/docker/stack-box";
import { useStackAction } from "@/features/docker/useStacks";
import { AwayBoxes } from "@/features/machines/MachineBox";
import {
	type MachineBoxes,
	useMachineBoxes,
} from "@/features/machines/useMachineBoxes";
import { useNow } from "@/features/machines/useMachines";
import { useWideLayout } from "@/features/native/app-host";
import { useHostInfo } from "@/lib/host";

type Filter = "all" | "running" | "attention" | "stopped";

// a stack whose box is away is neither running nor stopped: nothing is known of it
const matchesFilter = (s: Stack, filter: Filter) =>
	filter === "all" ||
	(filter === "attention"
		? needsAttention(s)
		: !isAway(s) && s.state === (filter === "running" ? "running" : "stopped"));

const matchesQuery = (s: Stack, query: string) => {
	const needle = query.trim().toLowerCase();
	if (!needle) return true;
	return [
		s.name,
		...s.tags,
		...s.images,
		s.description,
		...s.publicHostnames,
		s.internalUrl ?? "",
	]
		.join(" ")
		.toLowerCase()
		.includes(needle);
};

function CutAlert({
	stack,
	boxes,
	onDeploy,
}: {
	stack: Stack;
	boxes: MachineBoxes;
	onDeploy: (name: string) => void;
}) {
	const cut = useCutOff(stack, boxes);
	if (!cut) return null;
	return (
		<Banner
			kind="warn"
			title={cut.title}
			action={
				<div className="dkr-alert-a">
					<Button size="sm" asChild>
						<NavLink href={stackHref(stack.name)}>Open stack</NavLink>
					</Button>
					<Button
						size="sm"
						variant="primary"
						icon="rocket"
						onClick={() => onDeploy(stack.name)}
					>
						Deploy again
					</Button>
				</div>
			}
		>
			Nothing was retried. Deploy again, or roll back to the last good version.
		</Banner>
	);
}

function CrashAlert({
	stack,
	boxes,
	onRestart,
}: {
	stack: Stack;
	boxes: MachineBoxes;
	onRestart: (s: Stack) => void;
}) {
	const restarting = stack.busy?.op === "restart";
	return (
		<section
			className="card card-bad dkr-alert"
			aria-label="Stack needs attention"
		>
			<span className="dkr-alert-ic">
				<Icon name="alert-triangle" />
			</span>
			<div className="dkr-alert-t">
				<h2>{onStackBox(stack, boxes)} is crash looping</h2>
				<p>
					<b>{stack.containers.total - stack.containers.up}</b> of{" "}
					{stack.containers.total} containers are down and restarted{" "}
					<b>{stack.restarts10m}× in 10 min</b>.
				</p>
			</div>
			<div className="dkr-alert-a">
				<Button icon="file-text" asChild>
					<NavLink href={stackHref(stack.name, "logs")}>View logs</NavLink>
				</Button>
				<Button
					variant="primary"
					icon="restart"
					disabled={stack.busy !== null}
					loading={restarting}
					onClick={() => onRestart(stack)}
				>
					{restarting ? "Restarting…" : "Restart"}
				</Button>
			</div>
		</section>
	);
}

function UpdateBanner({ images }: { images: ImageInfo[] }) {
	const updates = images.filter((i) => i.update?.available);
	const first = updates[0];
	if (!first) return null;
	const local = updates.filter((i) => i.repo && isLocalImageRef(i.repo));
	return (
		<div className="mt16 dkr-ban">
			<Banner
				kind="warn"
				title={
					local.length === updates.length
						? `Newer local build available${updates.length === 1 ? "" : ` (${updates.length})`}`
						: `${updates.length} image update${updates.length === 1 ? "" : "s"} available`
				}
				action={
					<Button size="sm" asChild>
						<NavLink href="/docker/images">Review update</NavLink>
					</Button>
				}
			>
				{first.repo}:{first.tag} · used by{" "}
				{first.usedBy.length ? first.usedBy.join(", ") : "no stack"}
			</Banner>
		</div>
	);
}

/** The stacks list: crash-loop alert, search, status and tag filters, table (desktop) or cards (phone). */
export function StacksPage() {
	const wide = useWideLayout();
	const { stacks, status, error, retry } = useDockerData();
	const images = useImages();
	const timeZone = useHostInfo().data?.timeZone;
	const now = useNow();
	const act = useStackAction();
	const menu = useStackMenu();
	const boxes = useMachineBoxes();
	const { filter: box, setFilter: setBox, inFilter } = useBoxFilter(boxes);
	const [filter, setFilter] = useState<Filter>("all");
	const [tag, setTag] = useState("all");
	const [query, setQuery] = useState("");

	const tags = useMemo(() => {
		const counts = new Map<string, number>();
		for (const s of stacks)
			for (const t of s.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
		return [...counts.entries()].sort(
			(a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
		);
	}, [stacks]);
	const visible = useMemo(
		() =>
			stacks
				.filter(
					(s) =>
						inFilter(s) &&
						matchesFilter(s, filter) &&
						matchesQuery(s, query) &&
						(tag === "all" || s.tags.includes(tag)),
				)
				.sort((a, b) => a.name.localeCompare(b.name)),
		[stacks, filter, query, tag, inFilter],
	);
	const crashing = stacks.filter((s) => s.state === "crashloop" && !isAway(s));
	const cutOff = stacks.filter(isCutOff);
	const clear = () => {
		setBox("all");
		setFilter("all");
		setTag("all");
		setQuery("");
	};
	const restart = (s: Stack) => void act(s.name, "restart");

	const filters: { value: Filter; label: string }[] = [
		{ value: "all", label: "All" },
		{ value: "running", label: "Running" },
		{ value: "attention", label: "Attention" },
		{ value: "stopped", label: "Stopped" },
	];

	if (stacks.length === 0) {
		return error ? (
			<Banner
				kind="error"
				title="Could not load the stacks"
				action={<RetryButton onClick={retry} />}
			>
				{error.message || "The host did not answer. Check that it is running."}
			</Banner>
		) : status === "loading" ? (
			<Skeleton kind="rows" lines={4} />
		) : (
			<Card>
				<Empty
					icon="layers"
					title="No stacks yet"
					text="Deploy a compose file, a folder on this host or a git repository. neod handles secrets, internal names and backups around it."
					actions={
						<Button variant="primary" icon="plus" asChild>
							<NavLink href="/docker/new">New stack</NavLink>
						</Button>
					}
				/>
			</Card>
		);
	}

	return (
		<>
			{status === "reconnecting" ? (
				<p className="dim t12" role="status">
					Reconnecting to the host. The list shows the last known state.
				</p>
			) : null}
			{crashing.map((s) => (
				<CrashAlert key={s.name} stack={s} boxes={boxes} onRestart={restart} />
			))}
			{cutOff.length > 0 ? (
				<div className="bx-away">
					{cutOff.map((s) => (
						<CutAlert
							key={s.name}
							stack={s}
							boxes={boxes}
							onDeploy={menu.redeploy}
						/>
					))}
				</div>
			) : null}
			<AwayBoxes entries={stacks.filter(isAway)} boxes={boxes}>
				{(away, count) => (
					<>
						Its {count === 1 ? "stack is" : `${count} stacks are`} shown the way{" "}
						{count === 1 ? "it was" : "they were"}. You cannot start, stop or
						open {count === 1 ? "it" : "them"} until {away.name} is back.
					</>
				)}
			</AwayBoxes>
			<div className="dkr-tools">
				<div className="dkr-search">
					<Input
						type="search"
						name="q"
						icon="search"
						value={query}
						placeholder="Search stacks, tags, addresses…"
						aria-label="Search stacks"
						onChange={(e) => setQuery(e.target.value)}
					/>
				</div>
				<Segmented
					label="Status filter"
					value={filter}
					onValueChange={(v) => setFilter(v as Filter)}
					options={filters}
				/>
			</div>
			<DockerBoxFilter
				boxes={boxes}
				entries={stacks}
				value={box}
				onChange={setBox}
			/>
			{tags.length ? (
				<div className="dkr-tagrow">
					<Icon name="tag" size="sm" />
					<fieldset className="chips scroll">
						<legend className="sr-only">Filter by tag</legend>
						<Chip
							pressed={tag === "all"}
							count={stacks.length}
							onClick={() => setTag("all")}
						>
							All
						</Chip>
						{tags.map(([t, n]) => (
							<Chip
								key={t}
								pressed={tag === t}
								count={n}
								onClick={() => setTag(t)}
							>
								{t}
							</Chip>
						))}
					</fieldset>
				</div>
			) : null}
			<div className={`mt16 dkr-stacks${boxes.multi ? " bx-tbl" : ""}`}>
				{wide ? (
					<StacksTable
						rows={visible}
						boxes={boxes}
						now={now}
						timeZone={timeZone}
						menu={menu.items}
						onRestart={restart}
						onClear={clear}
					/>
				) : (
					<StackCards
						rows={visible}
						boxes={boxes}
						now={now}
						timeZone={timeZone}
						menu={menu.items}
						onRestart={restart}
						onClear={clear}
					/>
				)}
			</div>
			{images.data ? <UpdateBanner images={images.data} /> : null}
			{menu.dialogs}
		</>
	);
}
