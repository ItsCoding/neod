import { useNavigate, useSearch } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { Icon } from "@/components/icons";
import { Badge, Chip } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Input } from "@/components/ui/fields";
import { RetryButton } from "@/components/ui/retry-button";
import { Segmented } from "@/components/ui/segmented";
import { StatusDot } from "@/components/ui/status-dot";
import { type Column, ResponsiveTable } from "@/components/ui/table";
import { ViewOnlyBanner } from "@/features/access/ViewOnlyBanner";
import { errorText } from "@/lib/errors";
import { AddDeviceDialog } from "./AddDeviceDialog";
import {
	type DeviceRow,
	filterRows,
	KIND_ICON,
	rowsOf,
	SEGMENT_LABEL,
	SEGMENTS,
	type Segment,
	segmentCounts,
	segmentOf,
	sortRows,
} from "./devices-model";
import { NetworkPage } from "./NetworkPage";
import { useCanChange, useLanTopology } from "./queries";
import { fmtAgo } from "./traffic/format";

const ALL = "all";

function StateDot({ row }: { row: DeviceRow }) {
	const text =
		row.online === null ? "State unknown" : row.online ? "Online" : "Offline";
	return (
		<span title={text}>
			<StatusDot
				kind={
					row.online === null ? "neutral" : row.online ? "running" : "stopped"
				}
			/>
			<span className="sr-only">{text}</span>
		</span>
	);
}

function NameCell({ row }: { row: DeviceRow }) {
	return (
		<div className="net-name">
			<StateDot row={row} />
			{row.kind ? <Icon name={KIND_ICON[row.kind]} size="sm" /> : null}
			<div className="min0">
				<div className="net-name-t">{row.name}</div>
				{row.tag ? <div className="net-name-s">{row.tag}</div> : null}
			</div>
			{row.device?.pinned ? (
				<span className="net-pin" title="Pinned">
					<Icon name="pin" size="sm" />
					<span className="sr-only">Pinned</span>
				</span>
			) : null}
			{row.unknown ? (
				<Badge kind="info" sq>
					New
				</Badge>
			) : null}
		</div>
	);
}

const lastSeenText = (row: DeviceRow, now: number): string => {
	if (row.online === true) return "Online now";
	if (row.lastSeen === null) return "—";
	return fmtAgo(row.lastSeen, now);
};

function columns(now: number): Column<DeviceRow>[] {
	return [
		{
			key: "name",
			label: "Name",
			render: (r) => <NameCell row={r} />,
		},
		{ key: "maker", label: "Maker", render: (r) => r.maker ?? "—" },
		{
			key: "ip",
			label: "IP",
			render: (r) => <span className="mono">{r.ip ?? "—"}</span>,
		},
		{
			key: "mac",
			label: "MAC",
			render: (r) =>
				r.mac ? (
					<span className="net-mac">
						<span className="mono">{r.mac}</span>
						{r.privateMac ? (
							<Badge kind="outline" sq>
								private address
							</Badge>
						) : null}
					</span>
				) : (
					"—"
				),
		},
		{
			key: "segment",
			label: "Segment",
			render: (r) => SEGMENT_LABEL[r.segment],
		},
		{
			key: "seen",
			label: "Last seen",
			align: "r",
			render: (r) => lastSeenText(r, now),
		},
	];
}

/**
 * Network › Devices: everything on the LAN, inside neo and on the tailnet in one table, online first. `?segment=lan|neo|tailnet`
 * narrows it, `?filter=new` shows the devices nobody has looked at yet (the attention link goes there). Adding a device is open
 * to whoever may change the Network app.
 */
export function DevicesPage() {
	const topology = useLanTopology();
	const canChange = useCanChange();
	const search = useSearch({ strict: false }) as Record<string, unknown>;
	const navigate = useNavigate();
	const [query, setQuery] = useState("");
	const [adding, setAdding] = useState(false);
	const segment = segmentOf(search.segment);
	const unknownOnly = search.filter === "new";
	const pinnedOnly = search.filter === "pinned";

	const all = useMemo(
		() => (topology.data ? rowsOf(topology.data) : []),
		[topology.data],
	);
	const counts = segmentCounts(all);
	const pinnedCount = all.filter((r) => r.device?.pinned).length;
	const rows = useMemo(
		() =>
			sortRows(filterRows(all, { segment, unknownOnly, pinnedOnly, query })),
		[all, segment, unknownOnly, pinnedOnly, query],
	);
	const now = Date.now();

	const show = (patch: {
		segment?: Segment | null;
		filter?: string | null;
	}) => {
		const next: Record<string, unknown> = {
			...(search.segment ? { segment: search.segment } : {}),
			...(search.filter ? { filter: search.filter } : {}),
		};
		if ("segment" in patch) {
			if (patch.segment) next.segment = patch.segment;
			else delete next.segment;
		}
		if ("filter" in patch) {
			if (patch.filter) next.filter = patch.filter;
			else delete next.filter;
		}
		void navigate({ search: next, replace: true } as never);
	};

	let body: React.ReactNode;
	if (topology.isLoadingError) {
		body = (
			<Banner
				kind="error"
				title="The device list could not be read"
				action={
					<RetryButton
						loading={topology.isFetching}
						onClick={() => void topology.refetch()}
					/>
				}
			>
				{errorText(
					topology.error,
					"If it stays like this, look at the neod service log.",
				)}
			</Banner>
		);
	} else if (!topology.data) {
		body = <Skeleton kind="rows" lines={5} />;
	} else {
		const lan = topology.data.lan;
		body = (
			<>
				{lan.sweep === "refused" ? (
					<Banner kind="info" title="Looking for devices is limited here">
						{lan.refusal ??
							"This network is too large or not private, so neod does not sweep it."}{" "}
						Devices are still learned from what neod sees on the network.
					</Banner>
				) : null}
				{all.length === 0 ? (
					<Empty
						icon="network"
						title="No devices yet"
						text="Devices appear here once discovery runs."
						actions={
							<Button
								icon="plus"
								disabled={!canChange}
								onClick={() => setAdding(true)}
							>
								Add device
							</Button>
						}
					/>
				) : (
					<ResponsiveTable
						columns={columns(now)}
						rows={rows}
						rowKey={(r) => r.key}
						rowHref={(r) => r.href ?? undefined}
						lead={(r) => <StateDot row={r} />}
						title={(r) => r.name}
						sub={(r) =>
							[r.ip, r.maker, r.tag].filter((x) => x !== null).join(" · ")
						}
						trail={(r) => lastSeenText(r, now)}
						empty={
							<Empty
								icon="search"
								title="No device matches"
								text={
									unknownOnly
										? "There is no new device to look at."
										: pinnedOnly
											? "No device is pinned. Pin a device on its page to keep it in the sidebar."
											: "Change the search or the segment."
								}
							/>
						}
					/>
				)}
			</>
		);
	}

	return (
		<NetworkPage current="devices">
			<ViewOnlyBanner app="network" />
			<div className="net-tools">
				<Segmented
					label="Segment"
					value={segment ?? ALL}
					onValueChange={(value) => show({ segment: segmentOf(value) })}
					options={[
						{ value: ALL, label: "All", count: all.length },
						...SEGMENTS.map((s) => ({
							value: s,
							label: SEGMENT_LABEL[s],
							count: counts[s],
						})),
					]}
				/>
				<div className="net-search">
					<Input
						icon="search"
						type="search"
						placeholder="Search devices"
						aria-label="Search devices"
						value={query}
						onChange={(e) => setQuery(e.currentTarget.value)}
					/>
				</div>
				<Button
					icon="pin"
					aria-pressed={pinnedOnly}
					onClick={() => show({ filter: pinnedOnly ? null : "pinned" })}
				>
					{`Pinned (${pinnedCount})`}
				</Button>
				<Button
					variant="primary"
					icon="plus"
					disabled={!canChange}
					onClick={() => setAdding(true)}
				>
					Add device
				</Button>
			</div>
			{unknownOnly ? (
				<div className="net-chips">
					<Chip onRemove={() => show({ filter: null })}>New devices</Chip>
				</div>
			) : null}
			{body}
			<AddDeviceDialog open={adding} onOpenChange={setAdding} />
		</NetworkPage>
	);
}
