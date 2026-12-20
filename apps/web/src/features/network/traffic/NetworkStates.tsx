import type { FlowSourceKind, NetflowsStatus } from "@neo/shared";
import { useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";
import { useWatchJob } from "@/lib/use-watch-job";
import { EnableDialog } from "./EnableDialog";
import { fmtMinute, fmtWindow } from "./format";

/** The off state: a ghost globe, what the tab does, and "Turn on". */
export function OffState() {
	const [dialog, setDialog] = useState(false);
	return (
		<div className="nf-off">
			<svg className="ghost" viewBox="0 0 160 160" aria-hidden="true">
				<circle
					cx="80"
					cy="80"
					r="64"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.2"
				/>
				{[1, 2, 3, 4, 5].map((i) => (
					<ellipse
						key={i}
						cx="80"
						cy="80"
						rx={i * 13}
						ry="64"
						fill="none"
						stroke="currentColor"
						strokeWidth=".7"
						opacity=".5"
					/>
				))}
				<path
					d="M16,80 H144 M24,52 H136 M24,108 H136"
					stroke="currentColor"
					strokeWidth=".7"
					opacity=".5"
				/>
				<circle cx="80" cy="80" r="3.5" fill="currentColor" />
			</svg>
			<h2>Network flows are off</h2>
			<p>
				neod can show who talks to whom: which of your stacks, machines and host
				services contact the internet, and which devices contact them. It also
				tells you when something reaches a destination for the first time.
			</p>
			<Button variant="primary" onClick={() => setDialog(true)}>
				Turn on
			</Button>
			<p className="fine">Turning this on asks you to confirm.</p>
			{dialog ? <EnableDialog onClose={() => setDialog(false)} /> : null}
		</div>
	);
}

type BannerProps = {
	kind: "warn" | "info";
	icon: IconName;
	children: React.ReactNode;
	actions?: React.ReactNode;
};

function NfBanner({ kind, icon, children, actions }: BannerProps) {
	return (
		<div className={`nf-banner ${kind}`} role="status">
			<Icon name={icon} />
			<div className="grow">{children}</div>
			{actions ? <div className="acts">{actions}</div> : null}
		</div>
	);
}

const SOURCE_TEXT: Record<FlowSourceKind, string> = {
	ct: "the connection events",
	ctdump: "the list of open connections",
	pcap: "the names (DNS and TLS)",
};

/** The geo data update: a signed-in session starts the monthly job now. */
function useGeoipUpdate() {
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [starting, setStarting] = useState(false);
	const [jobId, setJobId] = useState<string | null>(null);
	// The job runs for a while: when it ends the status (the banner about a missing database) and the rows are read again.
	const { done } = useWatchJob(jobId, {
		invalidate: [["netflows"]],
		onDone: (job) =>
			toast(
				job.state === "succeeded"
					? "The location data is up to date"
					: "The location data could not be updated",
				{ kind: job.state === "succeeded" ? "success" : "error" },
			),
	});
	const busy = starting || (jobId !== null && !done);
	const run = async () => {
		setStarting(true);
		setJobId(null);
		try {
			const started = await retryAfterConfirm(() =>
				trpcClient.netflows.geoipUpdate.mutate(),
			);
			setJobId(started.jobId);
			toast("Updating the location data", { kind: "info" });
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError))
				toast.error("Could not start the location data update", cause);
		} finally {
			setStarting(false);
		}
	};
	return { busy, run };
}

export function GeoipUpdateButton({
	label = "Update now",
}: {
	label?: string;
}) {
	const { busy, run } = useGeoipUpdate();
	return (
		<Button size="sm" loading={busy} disabled={busy} onClick={() => void run()}>
			{label}
		</Button>
	);
}

/**
 * The banner about the missing location database. It stays on screen while the update runs and says so ("Updating…" with a bar)
 * until the job ends; then the status is read again and the banner goes away.
 */
function GeoipBanner() {
	const { busy, run } = useGeoipUpdate();
	return (
		<NfBanner
			kind="info"
			icon="info"
			actions={
				<Button
					size="sm"
					loading={busy}
					disabled={busy}
					onClick={() => void run()}
				>
					{busy ? "Updating…" : "Update now"}
				</Button>
			}
		>
			{busy ? (
				<>
					<b>Updating the location data…</b> neod is downloading the country
					list. This takes a moment.
					<Progress indeterminate thin ariaLabel="Updating the location data" />
				</>
			) : (
				<>
					<b>No location database yet.</b> Destinations sit on the "unknown
					location" ring until neod has downloaded the country list (it does so
					by itself once a day).
				</>
			)}
		</NfBanner>
	);
}

/**
 * What is wrong or unusual about the capture, said once at the top: learning, a kernel setting that is off, a source that
 * restarts or is missing, no location database, lossy windows, and the row cap. Each is a banner of the same shape.
 */
export function NetworkBanners({
	status,
	now,
	lossyWindows,
	lossyOpen,
	onDismissLossy,
	capped,
	truncated,
}: {
	status: NetflowsStatus;
	now: number;
	/** How many lossy windows the current range holds. */
	lossyWindows: number;
	lossyOpen: boolean;
	onDismissLossy: () => void;
	capped: boolean;
	/** The table holds fewer rows than the query matched. */
	truncated: boolean;
}) {
	const items: React.ReactNode[] = [];
	if (status.learningUntil !== null && status.learningUntil > now)
		items.push(
			<NfBanner key="learning" kind="info" icon="info">
				<b>neod is learning what is normal.</b> Until{" "}
				<span className="tm">
					{new Date(status.learningUntil).toDateString() ===
					new Date(now).toDateString()
						? fmtMinute(status.learningUntil)
						: `${fmtMinute(status.learningUntil)} tomorrow`}
				</span>{" "}
				the "new destination" badges and alerts stay off. Everything else works
				already.
			</NfBanner>,
		);
	if (!status.prereq.packages || !status.prereq.units)
		items.push(
			<NfBanner key="pkg" kind="warn" icon="alert-triangle">
				<b>The capture tools are not installed.</b> The conntrack and tcpdump
				packages or the neo-flows units are missing on this host, so nothing is
				recorded. Run the installer again to add them.
			</NfBanner>,
		);
	if (!status.prereq.brNetfilter)
		items.push(
			<NfBanner key="br" kind="warn" icon="alert-triangle">
				<b>Machine traffic isn't visible: br_netfilter is off.</b> Flows from
				machines are missing from every number on this page. Turn on the
				br_netfilter kernel module on the host to include them.
			</NfBanner>,
		);
	if (!status.prereq.acct)
		items.push(
			<NfBanner key="acct" kind="info" icon="info">
				<b>Byte counts are off.</b> You still see who talks to whom and how
				often, but not how much. Turn on conntrack byte accounting (
				<code>net.netfilter.nf_conntrack_acct</code>) to bring sizes back.
			</NfBanner>,
		);
	if (!status.prereq.timestamp)
		items.push(
			<NfBanner key="ts" kind="info" icon="info">
				<b>Connection times are approximate.</b> Conntrack timestamps are off,
				so a flow's times are when neod saw it.
			</NfBanner>,
		);
	for (const kind of ["ct", "ctdump", "pcap"] as const) {
		const state = status.sources[kind];
		if (state === "restarting" || state === "missing")
			items.push(
				<NfBanner key={`src-${kind}`} kind="warn" icon="alert-triangle">
					<b>
						{state === "restarting"
							? "A capture source is restarting."
							: "A capture source is missing."}
					</b>{" "}
					{state === "restarting"
						? `neod is reconnecting to ${SOURCE_TEXT[kind]}; numbers may lag for a moment.`
						: `neod cannot reach ${SOURCE_TEXT[kind]}, so that part is empty.`}
				</NfBanner>,
			);
	}
	if (status.geoip.country === "missing") items.push(<GeoipBanner key="geo" />);
	if (lossyOpen && lossyWindows > 0) {
		const latest = status.lastLossy.at(-1);
		items.push(
			<NfBanner
				key="lossy"
				kind="warn"
				icon="alert-triangle"
				actions={
					<Button
						variant="ghost"
						size="sm"
						iconOnly
						aria-label="Dismiss"
						onClick={onDismissLossy}
					>
						<Icon name="x-circle" />
					</Button>
				}
			>
				{latest ? (
					<span className="tm">{fmtWindow(latest.from, latest.to)}</span>
				) : null}{" "}
				lossy: the kernel dropped connection events; totals were resynced.
				Numbers for those minutes are a lower bound.
			</NfBanner>,
		);
	}
	if (capped)
		items.push(
			<NfBanner key="cap" kind="info" icon="info">
				<b>The oldest history was removed to keep the database small.</b> A long
				range is incomplete at its start.
			</NfBanner>,
		);
	if (truncated)
		items.push(
			<NfBanner key="trunc" kind="info" icon="info">
				The table shows the biggest 200 flows of this view. Narrow the filters
				to see the rest.
			</NfBanner>,
		);
	return <div className="nf-banners">{items}</div>;
}
