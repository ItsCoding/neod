import "./activity.css";
import { Spark } from "@/components/charts/Spark";
import { Icon } from "@/components/icons";
import { bytes, percent, rate } from "./format";
import { useActivityHistory, useActivityLive } from "./useActivity";
import { useWidgets, type WidgetId } from "./widgets";

function Frame({
	id,
	title,
	onHide,
	children,
}: {
	id: WidgetId;
	title: string;
	onHide: () => void;
	children: React.ReactNode;
}) {
	return (
		<section className="actw" data-widget={id} aria-label={`${title} widget`}>
			<div className="actw-h">
				<span>{title}</span>
				<button
					type="button"
					className="icon-btn actw-x"
					aria-label={`Hide the ${title} widget`}
					onClick={onHide}
				>
					<Icon name="x" size="sm" />
				</button>
			</div>
			{children}
		</section>
	);
}

/**
 * The widgets the owner switched on in the Activity app: CPU, memory and network of the host, as small live cards at the
 * top right of the desktop, behind the windows. With none on (or the Activity app off) nothing renders and nothing is
 * subscribed.
 */
export function DesktopWidgets({ enabled }: { enabled: boolean }) {
	const [on] = useWidgets();
	if (!enabled || !(on.cpu || on.memory || on.network)) return null;
	return <WidgetLayer />;
}

function WidgetLayer() {
	const [on, set] = useWidgets();

	const live = useActivityLive();
	const history = useActivityHistory("host", "host", "15m");
	const host = live.latest?.rows.find((r) => r.kind === "host");
	const cpu = (history.data ?? []).map((p) => p.cpuPct);
	return (
		<div className="actw-layer" data-testid="desktop-widgets">
			{on.cpu ? (
				<Frame id="cpu" title="CPU" onHide={() => set("cpu", false)}>
					<div className="actw-v">{host ? percent(host.cpuPct) : "-"}</div>
					{cpu.length > 1 ? (
						<Spark
							data={cpu}
							max={Math.max(10, ...cpu) * 1.15}
							height={28}
							ariaLabel="CPU of the host, last 15 minutes"
						/>
					) : null}
				</Frame>
			) : null}
			{on.memory ? (
				<Frame id="memory" title="Memory" onHide={() => set("memory", false)}>
					<div className="actw-v">{host ? bytes(host.memBytes) : "-"}</div>
					<div className="actw-sub">
						{host?.totalBytes ? `of ${bytes(host.totalBytes)}` : "in use"}
					</div>
				</Frame>
			) : null}
			{on.network ? (
				<Frame
					id="network"
					title="Network"
					onHide={() => set("network", false)}
				>
					<div className="actw-v">{host ? rate(host.netRxBps) : "-"}</div>
					<div className="actw-sub">
						in, {host ? rate(host.netTxBps) : "-"} out
					</div>
				</Frame>
			) : null}
		</div>
	);
}
