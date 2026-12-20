import type { VulnDetailView } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import { useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { isJobFailure, useJob } from "@/features/docker/JobLog";
import { UpdateDialog } from "@/features/docker/lists/UpdateDialog";
import { useImages } from "@/features/docker/queries";
import { errorText } from "@/features/settings/format";
import { useAptStatus } from "@/features/settings/updates/queries";
import { UpgradeDialog } from "@/features/settings/updates/UpgradeDialog";
import { trpcClient } from "@/lib/trpc";
import { useOverview } from "../queries";
import { RunLog } from "../RunLog";
import { rowId } from "../target-id";
import { VmUpgradeDialog } from "../VmUpgradeDialog";
import { dayText, fixBox, SEV_KIND, SEV_LABEL, TIER_LABEL } from "./labels";
import {
	useRestore,
	useScanStatus,
	useVulnDetail,
	type VulnSelection,
	vulnsKey,
} from "./queries";

/** Only https links are rendered as links, whatever the server sent. */
const safeLinks = (detail: VulnDetailView["detail"]): string[] => {
	if (!detail) return [];
	const all = [detail.primaryUrl, ...detail.references].filter(
		(u): u is string => typeof u === "string" && u.startsWith("https://"),
	);
	return [...new Set(all)];
};

const linkLabel = (url: string) => url.replace(/^https:\/\//, "");

function InstallHost() {
	const status = useAptStatus();
	const [open, setOpen] = useState(false);
	const check = status.data?.lastCheck;
	return (
		<>
			<Button
				variant="primary"
				disabled={!check || status.data?.running != null}
				onClick={() => setOpen(true)}
			>
				Install updates…
			</Button>
			{open && check ? (
				<UpgradeDialog check={check} onClose={() => setOpen(false)} />
			) : null}
		</>
	);
}

function InstallVm({ target }: { target: VulnSelection }) {
	const overview = useOverview(false);
	const toast = useToast();
	const [open, setOpen] = useState(false);
	const row = (overview.data ?? []).find(
		(r) => r.kind === "vm" && r.ref === target.ref,
	);
	return (
		<>
			<Button variant="primary" disabled={!row} onClick={() => setOpen(true)}>
				Install updates…
			</Button>
			{open && row ? (
				<VmUpgradeDialog
					row={row}
					onStarted={() =>
						toast(`Installing updates in ${row.name}`, {
							sub: "The scan runs again when they are in.",
						})
					}
					onClose={() => setOpen(false)}
				/>
			) : null}
		</>
	);
}

function UpdateImage({ target }: { target: VulnSelection }) {
	const images = useImages();
	const [open, setOpen] = useState(false);
	const image = (images.data ?? []).find(
		(i) => `${i.repo}:${i.tag ?? "latest"}` === target.ref,
	);
	return (
		<>
			<Button variant="primary" disabled={!image} onClick={() => setOpen(true)}>
				Update image…
			</Button>
			{open && image ? (
				<UpdateDialog image={image} onClose={() => setOpen(false)} />
			) : null}
		</>
	);
}

/**
 * "Check new image": scans the image the registry has now and compares it with this one. It takes a minute or two; the box
 * says so while it runs and the fix state changes by itself when it is done.
 */
function CheckImage({
	target,
	onChecking,
	onJob,
}: {
	target: VulnSelection;
	onChecking: (checking: boolean) => void;
	/** The job whose log is worth showing: set when the check starts, kept after it ends. */
	onJob: (jobId: string) => void;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const [starting, setStarting] = useState(false);
	const [jobId, setJobId] = useState<string | null>(null);
	const [queued, setQueued] = useState(false);
	const { job } = useJob(jobId);
	const failed = isJobFailure(job);
	const done = job?.state === "succeeded";
	const running = jobId !== null && !done && !failed;
	const checking = starting || queued || running;
	const scan = useScanStatus(queued);

	useEffect(() => onChecking(checking), [checking, onChecking]);

	useEffect(() => {
		if (!done && !failed) return;
		setJobId(null);
		void queryClient.invalidateQueries({ queryKey: vulnsKey });
		if (failed)
			toast("The check did not finish", {
				kind: "error",
				sub: job?.message || "Try it again in a while.",
			});
	}, [done, failed, job?.message, queryClient, toast]);

	// A request that waited behind another scan is over when the scanner is idle again.
	useEffect(() => {
		if (queued && scan.data && !scan.data.active && scan.data.queued === 0) {
			setQueued(false);
			void queryClient.invalidateQueries({ queryKey: vulnsKey });
		}
	}, [queued, scan.data, queryClient]);

	async function start() {
		setStarting(true);
		try {
			const result = await retryAfterConfirm(() =>
				trpcClient.maintenance.image.check.mutate({ ref: target.ref }),
			);
			if (result.jobId) {
				setJobId(result.jobId);
				onJob(result.jobId);
			} else setQueued(true);
		} catch (cause) {
			toast("The check did not start", {
				kind: "error",
				sub: errorText(cause),
			});
		} finally {
			setStarting(false);
		}
	}

	return (
		<Button disabled={checking} loading={checking} onClick={() => void start()}>
			Check new image
		</Button>
	);
}

function FixSection({
	view,
	target,
}: {
	view: VulnDetailView;
	target: VulnSelection;
}) {
	const [checking, setChecking] = useState(false);
	const [checkJob, setCheckJob] = useState<string | null>(null);
	const { fix } = view;
	const box = fixBox(fix);
	return (
		<>
			<h4>Fix</h4>
			{checking ? (
				<div className="mx-fix none" role="status">
					<span className="mx-scan">
						<Icon name="loader" size="sm" spin />
						<span>Scanning the new image. This takes a minute or two.</span>
					</span>
				</div>
			) : (
				<div className={clsx("mx-fix", box.tone)}>{box.text}</div>
			)}
			<div className="mx-actions">
				{fix.kind === "apt-waiting" && target.kind === "host" ? (
					<InstallHost />
				) : null}
				{fix.kind === "apt-waiting" && target.kind === "vm" ? (
					<InstallVm target={target} />
				) : null}
				{fix.kind === "image-unchecked" || checking ? (
					<CheckImage
						target={target}
						onChecking={setChecking}
						onJob={setCheckJob}
					/>
				) : null}
				{fix.kind === "image-fixed" ? <UpdateImage target={target} /> : null}
			</div>
			{checkJob ? (
				<RunLog
					key={checkJob}
					source={{
						kind: "job",
						id: checkJob,
						title: "Checking the new image",
					}}
				/>
			) : null}
		</>
	);
}

/**
 * One finding on one target: what the id is, what it touches, where the fix is and what to do about it. A pane next to the
 * list on a desktop, the body of a bottom sheet on a phone.
 */
export function CveDetail({
	sel,
	onIgnore,
}: {
	sel: VulnSelection;
	onIgnore: (view: VulnDetailView) => void;
}) {
	const query = useVulnDetail(sel);
	const restore = useRestore();
	if (query.isError)
		return (
			<div className="mx-cve-b">
				<p className="mx-cve-meta">
					Could not load this finding: {errorText(query.error)}
				</p>
			</div>
		);
	const view = query.data;
	if (!view)
		return (
			<div className="mx-cve-b">
				<Skeleton lines={5} />
			</div>
		);
	const detail = view.detail;
	const links = safeLinks(detail);
	return (
		<div className="mx-cve-b" data-testid="mx-cve-detail">
			<div>
				<Badge kind={SEV_KIND[view.severity]}>
					{SEV_LABEL[view.severity]}
					{detail?.cvssScore != null ? ` ${detail.cvssScore}` : ""}
				</Badge>
				{view.ignored ? (
					<Badge kind="outline" className="mx-ign-badge">
						Ignored
					</Badge>
				) : null}
			</div>
			<h3 className="mx-cve-title">{detail?.title ?? view.cve}</h3>
			{detail?.publishedAt || detail?.cvssVector ? (
				<p className="mx-cve-meta">
					{detail.publishedAt ? `Published ${dayText(detail.publishedAt)}` : ""}
					{detail.publishedAt && detail.cvssVector ? " · " : ""}
					{detail.cvssVector ?? ""}
				</p>
			) : null}
			{detail?.description ? (
				<p className="mx-cve-desc">{detail.description}</p>
			) : (
				<p className="mx-cve-meta">No description is stored for this id.</p>
			)}

			<h4>Affects</h4>
			<div className="mx-aff">
				<div className="mx-aff-r">
					<b className="mono">{view.target.name}</b>
					<Badge kind="outline">{TIER_LABEL[view.target.tier]}</Badge>
				</div>
				{view.affected.map((a) => (
					<div className="mx-cve-meta" key={`${a.pkg}:${a.installed}`}>
						{a.pkg} {a.installed} installed
						{a.fixed ? `, fixed in ${a.fixed}` : ""}
					</div>
				))}
				<NavLink
					className="btn btn-link"
					href={`/maintenance?open=${encodeURIComponent(rowId({ kind: view.target.kind, ref: view.target.ref }))}`}
				>
					Open in Overview
				</NavLink>
			</div>

			<FixSection
				key={`${sel.cve}:${sel.kind}:${sel.ref}`}
				view={view}
				target={sel}
			/>

			{links.length > 0 ? (
				<>
					<h4>Sources</h4>
					<ul className="mx-src">
						{links.map((url) => (
							<li key={url}>
								<a
									className="mx-link-src"
									href={url}
									target="_blank"
									rel="noopener noreferrer"
								>
									{linkLabel(url)}
								</a>
							</li>
						))}
					</ul>
				</>
			) : null}

			{view.alsoOn.length > 0 ? (
				<>
					<h4>Also on</h4>
					<p className="mx-cve-meta">
						{view.alsoOn.map((t) => t.name).join(", ")}
					</p>
				</>
			) : null}

			<div className="mx-cve-f">
				{view.ignored ? (
					<>
						{view.ignoreNote ? (
							<span className="mx-cve-meta mx-cve-note">
								Note: {view.ignoreNote}
							</span>
						) : null}
						<Button onClick={() => void restore(sel)}>Restore</Button>
					</>
				) : (
					<Button variant="ghost" onClick={() => onIgnore(view)}>
						Ignore…
					</Button>
				)}
			</div>
		</div>
	);
}
