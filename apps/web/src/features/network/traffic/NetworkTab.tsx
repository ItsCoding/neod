import type { FlowRow, FlowTickerItem, NetflowsStatus } from "@neo/shared";
import clsx from "clsx";
import {
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { Refreshing } from "@/components/ui/refreshing";
import { RetryButton } from "@/components/ui/retry-button";
import { useWideLayout } from "@/features/native/app-host";
import { DbIpCredit } from "./DbIpCredit";
import { DeleteHistoryDialog, DisableDialog } from "./EnableDialog";
import { FilterBar } from "./FilterBar";
import { FlowTable } from "./FlowTable";
import { cleared, toQueryInput } from "./filters";
import type { GlobeHandle } from "./Globe";
import {
	buildGlobeModel,
	EMPTY_MODEL,
	type Marker,
	markerIdOf,
	searchKeyOf,
} from "./globe-model";
import { KpiTiles } from "./KpiTiles";
import { GeoipUpdateButton, NetworkBanners, OffState } from "./NetworkStates";
import { NewDestinations } from "./NewDestinations";
import {
	useAlerts,
	useFilters,
	useFlowLive,
	useFlowQuery,
	useNetflowsStatus,
	useNewDestinations,
	useOwnerChoices,
} from "./queries";
import { Ticker } from "./Ticker";
import { TrafficMap } from "./TrafficMap";
import "./network.css";

// the globe and its land data are the heavy part of the tab: they load when the tab is opened and the feature is on
const Globe = lazy(() => import("./Globe").then((m) => ({ default: m.Globe })));

/** A clock that ticks every `ms`: the "x min ago" of the table and the end of the learning period follow it. */
function useNow(ms = 30_000): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), ms);
		return () => clearInterval(timer);
	}, [ms]);
	return now;
}

type Dialog = "disable" | "delete" | null;

function NetworkView({
	status,
	phone,
}: {
	status: NetflowsStatus;
	phone: boolean;
}) {
	const [filters, setFilters] = useFilters();
	const input = toQueryInput(filters);
	const query = useFlowQuery(input, true);
	const owners = useOwnerChoices(filters.range, true);
	const live = useFlowLive(true);
	const newOnes = useNewDestinations(true);
	const alerts = useAlerts(true);
	const switchOwners = useOwnerChoices("7d", true);
	const globeRef = useRef<GlobeHandle>(null);
	const [highlightId, setHighlightId] = useState<string | null>(null);
	const now = useNow();
	const [dialog, setDialog] = useState<Dialog>(null);
	const [dismissedLossy, setDismissedLossy] = useState<number | null>(null);
	const result = query.data;
	const latestLossy = status.lastLossy.at(-1);
	const lossyOpen =
		latestLossy === undefined || latestLossy.from !== dismissedLossy;
	const bytesOff = !status.prereq.acct;

	// the destinations that had traffic in the last minute pulse on the globe
	const liveIps = useMemo(
		() => new Set(live.latest?.rows.map((r) => r.peerIp) ?? []),
		[live.latest],
	);
	const globeModel = useMemo(
		() =>
			result
				? buildGlobeModel(result, {
						bytesOff,
						liveIps,
						allLive: filters.range === "live",
					})
				: EMPTY_MODEL,
		[result, bytesOff, liveIps, filters.range],
	);
	const showOnly = (m: Marker) => setFilters({ q: searchKeyOf(m) });
	const sortBy = (by: keyof FlowRow, defaultAsc: boolean) =>
		setFilters({
			sort:
				filters.sort.by === by
					? { by, dir: filters.sort.dir === "asc" ? "desc" : "asc" }
					: { by, dir: defaultAsc ? "asc" : "desc" },
		});
	const flare = useCallback(
		(t: FlowTickerItem) => globeRef.current?.flare(markerIdOf(t)),
		[],
	);

	return (
		<div className={clsx("nf", phone && "is-phone")}>
			<FilterBar
				filters={filters}
				onChange={setFilters}
				owners={owners.data ?? []}
				flows={result?.total ?? 0}
				phone={phone}
			/>
			{query.isError && !result ? (
				<Banner
					kind="error"
					title="The flows cannot be read"
					action={
						<RetryButton
							loading={query.isFetching}
							onClick={() => void query.refetch()}
						/>
					}
				>
					If it stays like this, look at the neod service log.
				</Banner>
			) : null}
			<NetworkBanners
				status={status}
				now={now}
				lossyWindows={result?.kpis.lossyWindows ?? 0}
				lossyOpen={lossyOpen}
				onDismissLossy={() => setDismissedLossy(latestLossy?.from ?? null)}
				capped={result?.capped ?? false}
				truncated={result ? result.total > result.rows.length : false}
			/>
			{result ? (
				<Refreshing active={query.isPlaceholderData}>
					<KpiTiles
						result={result}
						status={status}
						filters={filters}
						onShowLossy={() => setDismissedLossy(null)}
					/>
				</Refreshing>
			) : (
				<div aria-busy="true">
					<Skeleton lines={4} />
				</div>
			)}
			<section className="nf-hero" aria-label="Flow map">
				<Suspense
					fallback={
						<div className="nf-globe" aria-busy="true">
							<DbIpCredit />
						</div>
					}
				>
					<Globe
						model={globeModel}
						phone={phone}
						bytesOff={bytesOff}
						highlightId={highlightId}
						onShowOnly={showOnly}
						onHoverId={setHighlightId}
						handle={globeRef}
						creditSlot={<DbIpCredit />}
					/>
				</Suspense>
				<Ticker
					items={live.ticker}
					filters={filters}
					conn={live.conn}
					highlightId={highlightId}
					onHighlight={setHighlightId}
					onEvent={flare}
				/>
			</section>
			{result ? (
				<Refreshing active={query.isPlaceholderData}>
					<TrafficMap
						diagram={result.diagram}
						filters={filters}
						onFilter={setFilters}
						phone={phone}
						bytesOff={bytesOff}
					/>
				</Refreshing>
			) : null}
			<section className="nf-lower">
				<FlowTable
					rows={result?.rows ?? []}
					total={result?.total ?? 0}
					filters={filters}
					onSort={sortBy}
					onClear={() => setFilters(cleared(filters))}
					now={now}
					bytesOff={bytesOff}
					phone={phone}
					highlightId={highlightId}
					onHighlight={setHighlightId}
				/>
				<NewDestinations
					items={newOnes.data ?? []}
					alerts={alerts.data ?? []}
					choices={switchOwners.data ?? []}
					status={status}
					now={now}
				/>
			</section>
			<div className="nf-foot">
				<span className="grow" />
				{status.geoip.country === "ready" ? (
					<GeoipUpdateButton label="Update location data" />
				) : null}
				<Button size="sm" variant="ghost" onClick={() => setDialog("delete")}>
					Delete history
				</Button>
				<Button size="sm" variant="ghost" onClick={() => setDialog("disable")}>
					Turn off
				</Button>
			</div>
			{dialog === "disable" ? (
				<DisableDialog onClose={() => setDialog(null)} />
			) : null}
			{dialog === "delete" ? (
				<DeleteHistoryDialog onClose={() => setDialog(null)} />
			) : null}
		</div>
	);
}

/**
 * The Network tab of the Activity app: who talks to whom, live and over time. Off until the owner turns it on; then the
 * filters, the totals, the globe, the recent connections, the traffic map, the destinations and the new ones.
 */
export function NetworkTab() {
	const status = useNetflowsStatus();
	const phone = !useWideLayout();
	if (status.isError && !status.data)
		return (
			<Banner
				kind="error"
				title="Network flows do not answer"
				action={
					<RetryButton
						loading={status.isFetching}
						onClick={() => void status.refetch()}
					/>
				}
			>
				If it stays like this, look at the neod service log.
			</Banner>
		);
	if (!status.data)
		return (
			<div aria-busy="true">
				<Skeleton lines={5} />
			</div>
		);
	if (!status.data.enabled)
		return (
			<div className={clsx("nf", phone && "is-phone")}>
				<OffState />
			</div>
		);
	return <NetworkView status={status.data} phone={phone} />;
}
