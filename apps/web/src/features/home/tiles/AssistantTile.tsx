import type { AssistantChat, TileSize } from "@neo/shared";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { StatusDot, type StatusKind } from "@/components/ui/status-dot";
import { chatHref } from "@/features/assistant/hrefs";
import { LiveAssistant } from "@/features/assistant/LiveAssistant";
import { useAssistantWatch } from "@/features/assistant/queries";
import { dotKind } from "@/features/assistant/rail";
import { timeAgo } from "@/features/settings/format";
import { useFeatures } from "@/lib/features";
import { RowLink, rowsBy, TileHead, TileLoading } from "./parts";
import type { TileDef } from "./registry";

const ROWS = { "2x1": 1, "2x2": 5 } as const;
const DOT: Record<ReturnType<typeof dotKind>, StatusKind> = {
	idle: "stopped",
	run: "info",
	need: "warn",
	done: "running",
	bad: "error",
};

function AssistantBody({ size }: { size: TileSize }) {
	const on = useFeatures()?.includes("assistant") === true;
	// the watch reads the Assistant's api (the live one, as the Dock's badge does) and starts only on a host that has the Assistant
	return on ? (
		<LiveAssistant>
			<AssistantChats size={size} />
		</LiveAssistant>
	) : null;
}

function AssistantChats({ size }: { size: TileSize }) {
	const watch = useAssistantWatch();
	const chats: AssistantChat[] = Object.values(watch.chats).sort(
		(a, b) => b.updatedAt - a.updatedAt,
	);
	if (!watch.ready && chats.length === 0)
		return <TileLoading icon="sparkles" title="Assistant" />;
	const shown = chats.slice(0, rowsBy(size, ROWS));
	const needs = chats.filter((c) => c.needsYou).length;
	return (
		<div className="hm-body">
			<TileHead
				icon="sparkles"
				title="Assistant"
				aside={needs > 0 ? `${needs} need you` : undefined}
			/>
			<NavLink href={chatHref(null, true)} className="hm-ask">
				<Icon name="send" size="sm" />
				<span>Ask the Assistant…</span>
			</NavLink>
			{shown.length > 0 ? (
				<ul className="hm-list" aria-label="Recent chats">
					{shown.map((c) => (
						<li key={c.id}>
							<RowLink href={chatHref(c.id, true)}>
								<StatusDot kind={DOT[dotKind(c)]} />
								<span className="hm-rn">{c.title || "New chat"}</span>
								<span className="hm-rs">{timeAgo(c.updatedAt)}</span>
							</RowLink>
						</li>
					))}
				</ul>
			) : size === "2x1" ? null : (
				<p className="hm-empty">No chats yet.</p>
			)}
		</div>
	);
}

export const assistantTile: TileDef = {
	kind: "assistant",
	title: "Assistant",
	blurb: "Start a chat with the Assistant, and your recent chats.",
	icon: "sparkles",
	sizes: ["2x1", "2x2"],
	defaultSize: "2x1",
	feature: "assistant",
	featureOff: "Needs the Assistant, which is off on this host.",
	component: ({ size }) => <AssistantBody size={size} />,
	open: () => "/assistant",
};
