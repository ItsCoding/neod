import { DOCKER_ROUTE_NAMES, type StackDetail } from "@neo/shared";
import type { ReactNode } from "react";
import "../docker.css";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { PageHeader } from "@/components/ui/page-header";
import { RetryButton } from "@/components/ui/retry-button";
import { Tabs } from "@/components/ui/tabs";
import { stackHref } from "@/features/docker/format";
import { useStackEnv } from "@/features/docker/queries";
import { ApprovalBanner } from "@/features/docker/stack/Approval";
import { StackHeader } from "@/features/docker/stack/StackHeader";
import {
	isJellyfinStack,
	useMediaSupported,
} from "@/features/docker/stack/tv-versions";
import { stackStatus } from "@/features/docker/stack-box";
import {
	messageOf,
	useStackDetail,
	useStackSeed,
	useWatchStacks,
} from "@/features/docker/useStacks";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { useWideLayout } from "@/features/native/app-host";
import { neoCode } from "@/lib/errors";

export type StackTabId =
	| "overview"
	| "compose"
	| "files"
	| "env"
	| "storage"
	| "tv-versions"
	| "publishing"
	| "logs"
	| "deployments"
	| "settings";

/** One tab of the stack detail. The page shows the tabs it is given (the list in `tabs.tsx`). */
export type StackTab = {
	id: StackTabId;
	label: string;
	render: (stack: StackDetail, view: { jobId?: string }) => ReactNode;
	/** Red dot on the tab. */
	attention?: (stack: StackDetail) => boolean;
	/** Count next to the label. */
	count?: (
		stack: StackDetail,
		envCount: number | undefined,
	) => number | undefined;
};

/** The tabs a stack on another box does not have. */
const ONLY_HERE: StackTabId[] = ["files", "storage", "tv-versions"];

/** The tab of a URL segment: a known tab of this page, or Overview. */
export function resolveStackTab(
	segment: string | undefined,
	tabs: StackTab[],
): StackTabId {
	return tabs.some((t) => t.id === segment)
		? (segment as StackTabId)
		: "overview";
}

export function StackDetailPage({
	name,
	tab,
	tabs,
	jobId,
}: {
	name: string;
	tab: StackTabId;
	tabs: StackTab[];
	/** The job named in the address (the Deployments tab opens its log). */
	jobId?: string;
}) {
	const detail = useStackDetail(name);
	const seed = useStackSeed(name);
	const boxes = useMachineBoxes(Boolean(seed?.box));
	const wide = useWideLayout();
	const env = useStackEnv(name);
	useWatchStacks();
	// the TV versions tab is there for a Jellyfin stack the server can work with (a media folder and a GPU device)
	const tvVersions = useMediaSupported(name, isJellyfinStack(detail.data));

	// a read that fails again later leaves the page, and what is typed on it
	if (
		detail.isError &&
		(!detail.data || neoCode(detail.error) === "NOT_FOUND")
	) {
		if (neoCode(detail.error) === "NOT_FOUND") {
			return (
				<Card>
					<Empty
						icon="layers"
						title={`No stack called “${name}”`}
						text="It may have been deleted, or the link is old."
						actions={
							<Button variant="primary" icon="arrow-left" asChild>
								<NavLink href="/docker">All stacks</NavLink>
							</Button>
						}
					/>
				</Card>
			);
		}
		return (
			<Banner
				kind="error"
				title="Could not load the stack"
				action={<RetryButton onClick={() => void detail.refetch()} />}
			>
				{messageOf(detail.error, "The host did not answer.")}
			</Banner>
		);
	}
	if (!detail.data) {
		return (
			<>
				{seed ? (
					<PageHeader
						title={seed.name}
						back={{ label: "Stacks", href: "/docker" }}
						status={
							<Badge kind={stackStatus(seed, boxes).kind} dot>
								{stackStatus(seed, boxes).label}
							</Badge>
						}
					/>
				) : null}
				<Card>
					<Skeleton lines={4} />
				</Card>
			</>
		);
	}

	const stack = detail.data;
	const shown = tabs.filter(
		(t) =>
			(t.id !== "tv-versions" || tvVersions.data?.supported === true) &&
			// files and storage of an app on another box come in a later version
			!(stack.box && ONLY_HERE.includes(t.id)),
	);
	const current = shown.find((t) => t.id === tab) ?? shown[0];
	if (!current) return null;
	return (
		<>
			<StackHeader stack={stack} />
			{/* on every tab: a deploy can be started, and followed, from most of them */}
			<ApprovalBanner key={stack.id} stack={stack} />
			{stack.unanswered ? (
				<Banner kind="warn" title="A folder of this stack does not answer">
					{`${stack.unanswered} does not answer (is the server of that share reachable?), so the services are not listed.`}
				</Banner>
			) : null}
			{(DOCKER_ROUTE_NAMES as readonly string[]).includes(stack.name) ? (
				<Banner kind="warn" title="This name is also a Docker page">
					{`/docker/${stack.name} opens the ${stack.name} list of the Docker section, not this stack. Use the tabs to reach it, or duplicate the stack under another name. It keeps working as it is.`}
				</Banner>
			) : null}
			<div className={`dkr-tabs${wide ? "" : " is-pills"}`}>
				<Tabs
					className={wide ? undefined : "is-pills"}
					label="Stack sections"
					value={current.id}
					items={shown.map((t) => ({
						id: t.id,
						label: t.label,
						href: stackHref(stack.name, t.id),
						dot: t.attention?.(stack),
						count: t.count?.(stack, env.data?.vars.length),
					}))}
				/>
			</div>
			{/* keyed by the stack, not its name: what was typed for one stack is never saved on another */}
			<div
				key={stack.id}
				className={`dkr-body dkr-t-${current.id}`}
				data-tab={current.id}
			>
				{current.render(stack, { jobId })}
			</div>
		</>
	);
}
