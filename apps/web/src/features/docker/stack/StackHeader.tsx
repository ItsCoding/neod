import type { DeployResult, StackDetail } from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { NotBackedUp } from "@/components/NotBackedUp";
import { DONE, useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { MenuItem } from "@/components/ui/menu";
import { useToast } from "@/components/ui/toast";
import { useViewLevel } from "@/features/access/FullAccessOnly";
import { ExposureChips } from "@/features/docker/ExposureChips";
import {
	formatCpu,
	formatSize,
	formatWhen,
	isAway,
} from "@/features/docker/format";
import { SOURCE_ICON, StackIcon } from "@/features/docker/StackIcon";
import { downloadText } from "@/features/docker/StackMenu";
import { SOURCE_SHORT } from "@/features/docker/StacksTable";
import { DeleteStackDialog } from "@/features/docker/stack/DeleteStackDialog";
import { DeployDialog } from "@/features/docker/stack/DeployDialog";
import { DuplicateDialog } from "@/features/docker/stack/DuplicateDialog";
import { StackIconDialog } from "@/features/docker/stack/StackIconDialog";
import {
	StackBoxChip,
	stackBox,
	stackStatus,
	useCutOff,
} from "@/features/docker/stack-box";
import { useStackAction } from "@/features/docker/useStacks";
import { useReplace } from "@/features/machines/chrome";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { useNow } from "@/features/machines/useMachines";
import { HeroCard, type HeroFact } from "@/features/native/HeroCard";
import { useServicesOf } from "@/features/services/queries";
import { useHostInfo } from "@/lib/host";
import { useOpenService } from "@/lib/open-service";
import { trpcClient } from "@/lib/trpc";

/** What the "Last deploy" fact adds when that deploy did not end well (P-29: a failed deploy must not read as success). */
const DEPLOY_RESULT_NOTE: Record<DeployResult, string> = {
	succeeded: "",
	running: " · running",
	failed: " · failed",
	cancelled: " · cancelled",
	interrupted: " · interrupted",
	"needs-approval": " · waiting for approval",
};

const BADGE_KIND = {
	running: "running",
	stopped: "stopped",
	error: "error",
	warn: "warn",
	info: "info",
	neutral: "neutral",
} as const;

/**
 * The hero card of a stack (native UI spec 7.4, 9.3): the source tile, name, state, the source line with tags and exposure
 * chips, the facts Containers / CPU · Memory / Last deploy / Project folder and the stack-level actions.
 */
export function StackHeader({ stack }: { stack: StackDetail }) {
	const act = useStackAction();
	const toast = useToast();
	const replace = useReplace();
	const go = useGo();
	const services = useServicesOf("stack", stack.name);
	const openService = useOpenService();
	const now = useNow();
	const timeZone = useHostInfo().data?.timeZone;
	const [dialog, setDialog] = useState<
		"deploy" | "delete" | "duplicate" | null
	>(null);
	const [iconOpen, setIconOpen] = useState(false);
	const boxes = useMachineBoxes(stack.box !== undefined);
	// exporting and duplicating read the compose file, which takes full access
	const withheld = useViewLevel("docker");
	const far = stackBox(stack, boxes);
	const label = far ? `${stack.name} on ${far.name}` : stack.name;
	const cut = useCutOff(stack, boxes);
	const badge = stackStatus(stack, boxes, cut?.at);
	const away = isAway(stack);
	// an away stack reads as stopped, which says nothing: Stop is shown (off), not Start
	const up = stack.state !== "stopped" || isAway(stack);
	const busy = stack.busy !== null;

	const exportCompose = async () => {
		try {
			const compose = await trpcClient.stacks.compose.get.query({
				name: stack.name,
			});
			downloadText(`${stack.name}-compose.yaml`, compose.text, "text/yaml");
			toast(`Downloaded ${stack.name}-compose.yaml`, { kind: "success" });
		} catch (error) {
			toast.error(`Could not export ${label}`, error);
		}
	};

	const facts: HeroFact[] = [
		{
			label: "Containers",
			value: away
				? "—"
				: `${stack.containers.up} of ${stack.containers.total} up`,
		},
		{
			label: "CPU · Memory",
			value:
				stack.cpuPercent === null || stack.memoryBytes === null
					? "-"
					: `${formatCpu(stack.cpuPercent)} · ${formatSize(stack.memoryBytes)}`,
		},
		{
			label: "Last deploy",
			value: stack.lastDeploy
				? `r${stack.lastDeploy.rev} · ${formatWhen(stack.lastDeploy.at, now, timeZone)}${DEPLOY_RESULT_NOTE[stack.lastDeploy.result]}`
				: "-",
		},
		{
			label: "Project folder",
			value: <span className="mono dkr-wrap">{stack.projectDir}</span>,
		},
	];

	const more: MenuItem[] = [
		...(stack.source === "inline"
			? [
					{
						label: "Duplicate…",
						icon: "copy" as const,
						disabled: withheld || far?.away !== undefined,
						onSelect: () => setDialog("duplicate"),
					},
				]
			: []),
		{
			label: "Export compose file",
			icon: "download",
			disabled: withheld,
			onSelect: () => void exportCompose(),
		},
		// one entry per internal name: each name is its own app in the desktop
		...(openService
			? services.map((service) => ({
					label:
						services.length > 1
							? `Open ${service.label} in desktop`
							: "Open in desktop",
					icon: "monitor" as const,
					onSelect: () => openService(service.routeId),
				}))
			: []),
		{
			label: "View logs",
			icon: "file-text",
			onSelect: () => go(`/docker/${encodeURIComponent(stack.name)}/logs`),
		},
		{ divider: true },
		{
			label: "Delete stack…",
			icon: "trash",
			danger: true,
			disabled: far?.away !== undefined && !far.removed,
			onSelect: () => setDialog("delete"),
		},
	];

	return (
		<>
			<HeroCard
				back={{ label: "Stacks", href: "/docker" }}
				tile={
					<button
						type="button"
						className="dkr-icon-btn"
						aria-label="Change icon"
						title="Change icon"
						onClick={() => setIconOpen(true)}
					>
						<StackIcon stack={stack} size="lg" />
					</button>
				}
				title={stack.name}
				badges={
					<>
						<Badge
							kind={BADGE_KIND[badge.kind as keyof typeof BADGE_KIND]}
							dot={!badge.asleep}
							icon={badge.asleep ? "moon" : undefined}
						>
							{badge.label}
						</Badge>
						<StackBoxChip stack={stack} boxes={boxes} large />
						{far ? (
							<NotBackedUp box={far.name} thisName={far.thisName} />
						) : null}
					</>
				}
				sub={
					// it may be narrower than a long address, which its pill then cuts off
					<span className="dkr-hsub" style={{ minWidth: 0 }}>
						<span className="dkr-src">
							<Icon name={SOURCE_ICON[stack.source]} size="sm" />
							{stack.source === "git"
								? `Git · ${stack.gitBranch ?? "main"}`
								: SOURCE_SHORT[stack.source]}
						</span>
						{stack.source === "git" && stack.gitCommit ? (
							<span className="dkr-src is-mono">
								<Icon name="git-commit" size="sm" />
								{stack.gitCommit}
							</span>
						) : null}
						{stack.tags.length ? (
							<span className="dkr-hsub-tags">
								{stack.tags.map((t) => (
									<span key={t} className="dkr-tag">
										{t}
									</span>
								))}
							</span>
						) : null}
						<ExposureChips stack={stack} address={far?.box?.address} />
					</span>
				}
				facts={facts}
				actions={
					<>
						<Button
							icon="restart"
							loading={!far?.away && stack.busy?.op === "restart"}
							disabled={busy}
							disabledReason={far?.away}
							onClick={() => void act(stack.name, "restart")}
						>
							Restart
						</Button>
						{up ? (
							<Button
								icon="stop"
								loading={
									!far?.away &&
									(stack.busy?.op === "down" || stack.busy?.op === "stop")
								}
								disabled={busy}
								disabledReason={far?.away}
								onClick={() => void act(stack.name, "down")}
							>
								Stop
							</Button>
						) : (
							<Button
								icon="play"
								loading={
									!far?.away &&
									(stack.busy?.op === "up" || stack.busy?.op === "start")
								}
								disabled={busy}
								disabledReason={far?.away}
								onClick={() => void act(stack.name, "up")}
							>
								Start
							</Button>
						)}
						<Button
							variant="primary"
							icon="rocket"
							loading={!far?.away && stack.busy?.op === "deploy"}
							disabled={busy}
							disabledReason={far?.away}
							onClick={() => setDialog("deploy")}
						>
							Redeploy
						</Button>
					</>
				}
				more={far?.away ? [{ heading: far.away }, ...more] : more}
				moreLabel={`More actions for ${stack.name}`}
			/>
			{dialog === "deploy" ? (
				<DeployDialog
					name={stack.name}
					open
					onOpenChange={(open) => !open && setDialog(null)}
				/>
			) : null}
			{dialog === "delete" ? (
				<DeleteStackDialog
					name={stack.name}
					source={stack.source}
					ownFolder={stack.ownFolder}
					far={far}
					open
					onOpenChange={(open) => !open && setDialog(null)}
					onDeleted={() => replace("/docker", DONE)}
				/>
			) : null}
			{dialog === "duplicate" ? (
				<DuplicateDialog
					stack={stack}
					onBox={far?.name}
					open
					onOpenChange={(open) => !open && setDialog(null)}
				/>
			) : null}
			{iconOpen ? (
				<StackIconDialog stack={stack} open onOpenChange={setIconOpen} />
			) : null}
		</>
	);
}
