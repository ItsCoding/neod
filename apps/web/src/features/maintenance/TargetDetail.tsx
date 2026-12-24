import {
	type AptKernelUpdate,
	type AptManualKernel,
	type AptPackage,
	type ImageUpdateView,
	type JobView,
	kernelHoldText,
	kernelsBeside,
	type OverviewRow,
	SECURITY_KERNEL_HOW,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { useJob } from "@/features/docker/JobLog";
import { UpdateDialog } from "@/features/docker/lists/UpdateDialog";
import { useImages } from "@/features/docker/queries";
import { usePower } from "@/features/machines/useMachines";
import { errorText, timeAgo } from "@/features/settings/format";
import { useAptStatus } from "@/features/settings/updates/queries";
import { RebootDialog } from "@/features/settings/updates/RebootDialog";
import { UpgradeDialog } from "@/features/settings/updates/UpgradeDialog";
import { trpcClient } from "@/lib/trpc";
import { AutoUpdateLine } from "./autoupdate/AutoUpdateLine";
import { ChangelogVerdict } from "./changelogs/ChangelogVerdict";
import { ageText, spanText } from "./labels";
import { PackageTable } from "./PackageTable";
import {
	maintenanceRefreshKeys,
	overviewKey,
	useRefreshHostAfterCheck,
} from "./queries";
import { RecentHostRuns, RecentJobRuns } from "./RecentRuns";
import { InstallBanner, type LogSource, RunLog } from "./RunLog";
import { VmUpgradeDialog } from "./VmUpgradeDialog";
import "./maintenance.css";

const shortDigest = (d: string | null) =>
	d ? d.replace("sha256:", "").slice(0, 12) : "unknown";

const terminalHref = (target: string) =>
	`/terminal/new?target=${encodeURIComponent(target)}`;

/**
 * What a target's detail is made of. `before` is what comes above the actions (banners, the package table), `actions` the
 * buttons (null: none, not even the row), `after` what comes below (run log, recent runs, dialogs). On a row and in a sheet
 * they are laid out in that order; on a target's screen the actions are the hero's.
 */
export type DetailParts = {
	verdict: ReactNode;
	before: ReactNode;
	actions: ReactNode | null;
	after: ReactNode;
};
export type DetailFrame = (parts: DetailParts) => ReactNode;

/** The detail under a row of the Overview and in the phone's sheet. */
export const inlineFrame: DetailFrame = ({
	verdict,
	before,
	actions,
	after,
}) => (
	<div className="mx-detail">
		{verdict}
		{before}
		{actions === null ? null : <div className="mx-actions">{actions}</div>}
		{after}
	</div>
);

function KeptBack({
	names,
	packages,
	kernels,
	manual,
}: {
	names: string[];
	packages: AptPackage[];
	kernels: AptKernelUpdate[];
	manual: AptManualKernel[];
}) {
	// a kernel is said on its own: a security one in the sentence below, a newer one of the main archive in the row
	const rest = names.filter(
		(n) => ![...kernels, ...manual].some((k) => k.meta === n),
	);
	// a held one is told with the root script's sentence, whether or not it is also in the table above
	const held = kernels.filter((k) => k.held !== null);
	const free = kernelsBeside(packages, kernels).filter((k) => k.held === null);
	const metas = (list: AptKernelUpdate[]) => list.map((k) => k.meta).join(", ");
	if (rest.length === 0 && held.length === 0 && free.length === 0) return null;
	return (
		<p className="help">
			{rest.length > 0 ? (
				<>
					{rest.length} package{rest.length === 1 ? " is" : "s are"} held back
					because {rest.length === 1 ? "it needs" : "they need"} new
					dependencies or removals ({rest.slice(0, 4).join(", ")}
					{rest.length > 4 ? ", …" : ""}). neod never does that by itself;
					install them from a terminal if you want them.{" "}
				</>
			) : null}
			{held.length > 0
				? `A security kernel is held (${metas(held)}): ${held.map((k) => k.held).join(" ")} `
				: null}
			{free.length > 0
				? `A security kernel waits (${metas(free)}). ${SECURITY_KERNEL_HOW}`
				: null}
		</p>
	);
}

/** The host: its packages, the install with the workload acknowledgement, the waiting reboot, the live log of a run. */
function HostDetail({
	frame,
	verdict,
}: {
	frame: DetailFrame;
	verdict: ReactNode;
}) {
	const status = useAptStatus();
	const queryClient = useQueryClient();
	useRefreshHostAfterCheck();
	const [installing, setInstalling] = useState(false);
	const [rebooting, setRebooting] = useState(false);
	const data = status.data;
	// When a run ends the overview row (its summary and dot) is read again at once, not at the next poll.
	const wasRunning = useRef(false);
	const runningNow = data?.running != null;
	useEffect(() => {
		if (wasRunning.current && !runningNow)
			for (const queryKey of maintenanceRefreshKeys)
				void queryClient.invalidateQueries({ queryKey });
		wasRunning.current = runningNow;
	}, [runningNow, queryClient]);
	if (status.isError)
		return frame({
			verdict,
			before: (
				<Banner kind="error" title="Could not load the update status">
					{errorText(status.error)}
				</Banner>
			),
			actions: null,
			after: null,
		});
	if (!data)
		return frame({
			verdict,
			before: <Skeleton lines={3} />,
			actions: null,
			after: null,
		});
	const { running, lastCheck, reboot, available, kernelHold } = data;
	const hold = kernelHold ? kernelHoldText(kernelHold) : null;
	const rebootButton = (
		<Button
			size="sm"
			icon="power"
			disabled={running !== null}
			onClick={() => setRebooting(true)}
		>
			Reboot…
		</Button>
	);
	const packages = lastCheck?.packages ?? [];
	const hostSource: LogSource | null = running
		? {
				kind: "apt",
				id: running.id,
				running: true,
				title:
					running.kind === "check"
						? "Checking for updates"
						: "Installing updates",
			}
		: null;
	const installingNow = running !== null && running.kind !== "check";
	const before = (
		<>
			{hostSource ? (
				<InstallBanner source={hostSource} title={hostSource.title} />
			) : null}
			<AutoUpdateLine kind="host" itemRef="host" />
			{!available ? (
				<Banner kind="warn" title="neo-helper does not answer">
					Updates need the root helper. Check it with{" "}
					<span className="mono">systemctl status neo-helper.socket</span>.
				</Banner>
			) : null}
			{data.lastCheckError ? (
				<Banner kind="warn" title="The last check failed">
					{data.lastCheckError}
				</Banner>
			) : null}
			{hold ? (
				// no request to reboot; the button stays for the owner who decides to, and its question says the danger
				<Banner
					kind={kernelHold?.why === "incomplete" ? "error" : "warn"}
					title={hold.title}
					action={rebootButton}
				>
					{hold.detail}
				</Banner>
			) : reboot.required ? (
				<Banner kind="warn" title="A reboot is waiting" action={rebootButton}>
					Installed updates take effect after a reboot
					{reboot.packages.length > 0
						? ` (${reboot.packages.slice(0, 3).join(", ")}${reboot.packages.length > 3 ? ", …" : ""})`
						: ""}
					. Running machines and containers stop during it.
				</Banner>
			) : null}
			{packages.length > 0 ? <PackageTable packages={packages} /> : null}
			{lastCheck ? (
				<KeptBack
					names={lastCheck.keptBack}
					packages={packages}
					kernels={lastCheck.kernels ?? []}
					manual={lastCheck.manualKernels ?? []}
				/>
			) : null}
		</>
	);
	const actions = (
		<>
			{packages.length > 0 ? (
				<Button
					variant="primary"
					icon="download"
					loading={installingNow}
					disabled={!available || running !== null}
					onClick={() => setInstalling(true)}
				>
					{installingNow
						? "Installing…"
						: `Install ${packages.length} update${packages.length === 1 ? "" : "s"}`}
				</Button>
			) : null}
			<NavLink className="btn btn-ghost" href={terminalHref("host")}>
				Open terminal
			</NavLink>
		</>
	);
	const after = (
		<>
			{hostSource ? <RunLog source={hostSource} /> : null}
			<h4 className="mx-h">Recent runs</h4>
			<RecentHostRuns />
			{installing && lastCheck ? (
				<UpgradeDialog check={lastCheck} onClose={() => setInstalling(false)} />
			) : null}
			{rebooting ? <RebootDialog onClose={() => setRebooting(false)} /> : null}
		</>
	);
	return frame({ verdict, before, actions, after });
}

/** A Debian VM: why it is not covered (with the fix), its packages, the install with the live log. */
function VmDetail({
	row,
	frame,
	verdict,
}: {
	row: OverviewRow;
	frame: DetailFrame;
	verdict: ReactNode;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const power = usePower();
	const [installing, setInstalling] = useState(false);
	const [started, setStarted] = useState<string | null>(null);
	const [checking, setChecking] = useState(false);
	const packages = Array.isArray(row.updates) ? row.updates : [];
	const live =
		started ?? (row.upgrade?.state === "running" ? row.upgrade.jobId : null);
	const busy =
		row.upgrade?.state === "running" || row.upgrade?.state === "queued";
	// The overview row is read again as soon as the install ends (it shows the new package list).
	useJob(live, { invalidate: maintenanceRefreshKeys });

	async function checkAgain() {
		setChecking(true);
		try {
			await trpcClient.maintenance.vm.collect.mutate({ machineId: row.ref });
			await queryClient.invalidateQueries({ queryKey: overviewKey });
		} catch (cause) {
			toast("The check did not run", { kind: "error", sub: errorText(cause) });
		} finally {
			setChecking(false);
		}
	}

	if (row.state === "not-covered")
		return frame({
			verdict,
			before: (
				<div className="mx-note">
					<p>
						Not covered: {row.reason}.{" "}
						{row.action === "enrol"
							? "neod needs terminal access to look into the machine."
							: row.action === "start"
								? "Start it to see its updates."
								: ""}
					</p>
				</div>
			),
			actions: (
				<>
					{row.action === "enrol" ? (
						<NavLink
							className="btn btn-primary"
							href={`/machines/${encodeURIComponent(row.name)}`}
						>
							Enroll for terminal access
						</NavLink>
					) : null}
					{row.action === "start" ? (
						<Button
							variant="primary"
							onClick={() => void power(row.name, "start")}
						>
							Start {row.name}
						</Button>
					) : null}
				</>
			),
			after: null,
		});

	const vmSource: LogSource | null = live
		? {
				kind: "job",
				id: live,
				title: `Installing updates in ${row.name}`,
			}
		: null;
	const before = (
		<>
			{vmSource ? (
				<InstallBanner source={vmSource} title={vmSource.title} />
			) : null}
			{row.state === "failed" ? (
				<Banner kind="warn" title={row.reason ?? "The check failed"}>
					{row.dataAt
						? `The list below is from ${ageText(row.dataAt)}.`
						: "There is no earlier data."}
				</Banner>
			) : null}
			{row.rebootRequired ? (
				<div className="mx-note">
					<p>
						A reboot is waiting in {row.name}. neod never reboots a machine by
						itself.
					</p>
				</div>
			) : null}
			{packages.length > 0 ? <PackageTable packages={packages} /> : null}
			{row.state !== "failed" && row.listsAgeMs != null ? (
				<p className="help">
					The machine's own package lists are {spanText(row.listsAgeMs)} old; an
					install refreshes them first.
				</p>
			) : null}
		</>
	);
	const actions = (
		<>
			{packages.length > 0 ? (
				<Button
					variant="primary"
					icon="download"
					loading={busy}
					disabled={busy || row.state === "failed"}
					onClick={() => setInstalling(true)}
				>
					{busy
						? "Installing…"
						: `Install ${packages.length} update${packages.length === 1 ? "" : "s"}`}
				</Button>
			) : null}
			<Button
				icon="refresh"
				loading={checking}
				disabled={checking}
				onClick={() => void checkAgain()}
			>
				Check again
			</Button>
			<NavLink className="btn btn-ghost" href={terminalHref(row.name)}>
				Open terminal
			</NavLink>
		</>
	);
	const after = (
		<>
			{vmSource ? <RunLog source={vmSource} /> : null}
			<h4 className="mx-h">Recent runs</h4>
			<RecentJobRuns kind="vm" reference={row.ref} />
			{installing ? (
				<VmUpgradeDialog
					row={row}
					onStarted={(job: JobView) => setStarted(job.id)}
					onClose={() => setInstalling(false)}
				/>
			) : null}
		</>
	);
	return frame({ verdict, before, actions, after });
}

/** An image with a newer version at its registry: who uses it, the digests, the update with its log. */
function ImageDetail({
	row,
	frame,
	verdict,
}: {
	row: OverviewRow;
	frame: DetailFrame;
	verdict: ReactNode;
}) {
	const images = useImages();
	const [updating, setUpdating] = useState(false);
	const view =
		row.updates && !Array.isArray(row.updates)
			? (row.updates as ImageUpdateView)
			: null;
	const image = (images.data ?? []).find(
		(i) => `${i.repo}:${i.tag ?? "latest"}` === row.ref,
	);
	if (row.state === "failed")
		return frame({
			verdict,
			before: (
				<div className="mx-note">
					<p>{row.reason}</p>
				</div>
			),
			actions: null,
			after: null,
		});
	const before = (
		<>
			{view ? (
				<dl className="mx-kv">
					<dt>Used by</dt>
					<dd>
						{view.usedBy.length > 0 ? view.usedBy.join(", ") : "no stack"} (
						{view.containers} container{view.containers === 1 ? "" : "s"})
					</dd>
					<dt>On this host</dt>
					<dd className="mono">{shortDigest(view.localDigest)}</dd>
					<dt>At the registry</dt>
					<dd className="mono">{shortDigest(view.remoteDigest)}</dd>
					{view.checkedAt ? (
						<>
							<dt>Found</dt>
							<dd>{timeAgo(view.checkedAt)}</dd>
						</>
					) : null}
				</dl>
			) : null}
		</>
	);
	const actions = (
		<Button
			variant="primary"
			icon="download"
			disabled={!image}
			onClick={() => setUpdating(true)}
		>
			Update image…
		</Button>
	);
	const after = (
		<>
			<h4 className="mx-h">Recent runs</h4>
			<RecentJobRuns kind="image" reference={row.ref} />
			{updating && image ? (
				<UpdateDialog image={image} onClose={() => setUpdating(false)} />
			) : null}
		</>
	);
	return frame({ verdict, before, actions, after });
}

function NeoDetail({
	row,
	frame,
	verdict,
}: {
	row: OverviewRow;
	frame: DetailFrame;
	verdict: ReactNode;
}) {
	return frame({
		verdict,
		before: (
			<div className="mx-note">
				<p>{row.summary}.</p>
				<p>
					neod updates itself from a release you upload, and that stays in
					Settings: you check the version and confirm there.
				</p>
			</div>
		),
		actions: (
			<NavLink className="btn" href="/settings/updates">
				Open Settings &gt; Updates
			</NavLink>
		),
		after: null,
	});
}

/**
 * What a target shows: its changelog verdict, its state and what to do about it. Under a row of the Overview and in the
 * phone's sheet (the classic layout) it is `inlineFrame`; on the target's own screen `frame` puts the actions in the hero.
 */
export function TargetDetail({
	row,
	frame = inlineFrame,
}: {
	row: OverviewRow;
	frame?: DetailFrame;
}) {
	const verdict = <ChangelogVerdict row={row} />;
	return row.kind === "host" ? (
		<HostDetail frame={frame} verdict={verdict} />
	) : row.kind === "vm" ? (
		<VmDetail row={row} frame={frame} verdict={verdict} />
	) : row.kind === "image" ? (
		<ImageDetail row={row} frame={frame} verdict={verdict} />
	) : (
		<NeoDetail row={row} frame={frame} verdict={verdict} />
	);
}
