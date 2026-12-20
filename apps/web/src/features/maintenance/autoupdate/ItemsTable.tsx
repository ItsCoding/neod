import type { AutoUpdateItemView, AutoUpdateKind } from "@neo/shared";
import { useState } from "react";
import { Badge, type BadgeKind, Chips } from "@/components/ui/badge";
import { Empty } from "@/components/ui/empty";
import { ResponsiveTable } from "@/components/ui/table";
import { Tip } from "@/components/ui/tooltip";
import { formatDateTime } from "@/features/machines/format";
import { timeAgo } from "@/features/settings/format";
import { useHostInfo } from "@/lib/host";
import {
	KIND_FILTERS,
	KIND_LABEL,
	lastText,
	MODE_LABEL,
	OUTCOME_LABEL,
	runBadge,
} from "./labels";

export const itemHref = (id: string) => `/maintenance/auto-update/${id}`;

const MODE_BADGE: Record<AutoUpdateItemView["effective"]["mode"], BadgeKind> = {
	off: "outline",
	notify: "neutral",
	auto: "info",
};

/** The effective mode of an item; a clamped one says why on hover and focus. */
export function ModeBadge({ item }: { item: AutoUpdateItemView }) {
	const badge = (
		<Badge kind={MODE_BADGE[item.effective.mode]}>
			{MODE_LABEL[item.effective.mode]}
		</Badge>
	);
	if (!item.effective.clamp) return badge;
	return (
		<Tip text={item.effective.clamp}>
			{/* biome-ignore lint/a11y/noNoninteractiveTabindex: the reason is a tooltip, so the badge takes the focus */}
			<span tabIndex={0} className="au-clamped">
				{badge}
			</span>
		</Tip>
	);
}

export function HeldBadge({ item }: { item: AutoUpdateItemView }) {
	if (!item.hold) return null;
	return (
		<Tip text={item.hold.reason}>
			{/* biome-ignore lint/a11y/noNoninteractiveTabindex: the reason is a tooltip, so the badge takes the focus */}
			<span tabIndex={0}>
				<Badge kind="warn" icon="alert-triangle">
					Held
				</Badge>
			</span>
		</Tip>
	);
}

/** The items of auto-update: kind, name, mode, next run, last outcome and a held badge. A row opens the drawer. */
export function ItemsTable({ items }: { items: AutoUpdateItemView[] }) {
	const [kind, setKind] = useState<"all" | AutoUpdateKind>("all");
	const timeZone = useHostInfo().data?.timeZone;
	const count = (k: AutoUpdateKind) => items.filter((i) => i.kind === k).length;
	// Image projects exist only when stack files are on; the chip is there when an item of that kind is.
	const filters = KIND_FILTERS.filter(
		(f) =>
			f.value === "all" || count(f.value) > 0 || f.value !== "image-project",
	).map((f) => ({
		value: f.value,
		label: f.label,
		count: f.value === "all" ? items.length : count(f.value),
	}));
	const shown = kind === "all" ? items : items.filter((i) => i.kind === kind);
	const nextText = (i: AutoUpdateItemView) =>
		i.effective.mode === "auto" && !i.hold && i.nextDue !== null
			? formatDateTime(i.nextDue, timeZone)
			: "–";
	return (
		<div className="stack-12" data-testid="au-items">
			<Chips
				label="Kind"
				options={filters}
				value={kind}
				onValueChange={(v) => setKind(v as "all" | AutoUpdateKind)}
			/>
			<ResponsiveTable
				rows={shown}
				rowKey={(i) => i.id}
				rowHref={(i) => itemHref(i.id)}
				rowAttrs={(i) => ({ "data-testid": `au-row-${i.name}` })}
				empty={
					<Empty
						icon="layers"
						title="Nothing here"
						text="No item of this kind."
					/>
				}
				columns={[
					{
						key: "kind",
						label: "Kind",
						render: (i) => <span className="dim">{KIND_LABEL[i.kind]}</span>,
					},
					{
						key: "name",
						label: "Name",
						link: true,
						render: (i) => <b>{i.name}</b>,
					},
					{
						key: "mode",
						label: "Mode",
						render: (i) => <ModeBadge item={i} />,
					},
					{
						key: "next",
						label: "Next run",
						render: (i) => <span data-testid="au-next">{nextText(i)}</span>,
					},
					{
						key: "last",
						label: "Last",
						render: (i) =>
							i.last ? (
								<span className="row g8">
									<Badge
										kind={runBadge(i.last.outcome, null).kind}
										dot={i.last.outcome === null}
									>
										{i.last.outcome === null
											? "Running"
											: OUTCOME_LABEL[i.last.outcome]}
									</Badge>
									<span className="dim">{timeAgo(i.last.at)}</span>
								</span>
							) : (
								<span className="dim">–</span>
							),
					},
					{
						key: "held",
						label: "Held",
						srLabel: "Held",
						render: (i) => <HeldBadge item={i} />,
					},
				]}
				title={(i) => <b>{i.name}</b>}
				sub={(i) =>
					`${KIND_LABEL[i.kind]}${i.last ? ` · ${lastText(i.last)}` : ""}`
				}
				trail={(i) => (
					<span className="row g8">
						<HeldBadge item={i} />
						<ModeBadge item={i} />
					</span>
				)}
			/>
		</div>
	);
}
