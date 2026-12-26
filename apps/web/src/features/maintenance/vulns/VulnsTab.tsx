import type { VulnListRow, VulnScanStatus, VulnSeverity } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Chip } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { useAppHost, useWideLayout } from "@/features/native/app-host";
import { errorText, timeAgo } from "@/features/settings/format";
import { formatClock } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { useRefreshWhenDone } from "@/lib/use-watch-job";
import { ageText } from "../labels";
import { overviewKey } from "../queries";
import { RunLog } from "../RunLog";
import { CveDetail } from "./CveDetail";
import { FindingsTable, selectionOf } from "./FindingsTable";
import { IgnorePopover } from "./IgnorePopover";
import { dbAgeText, SEV_LABEL, TIER_HINT, TIER_LABEL } from "./labels";
import {
	scanStatusKey,
	useRestore,
	useScanStatus,
	useVulnList,
	VULNS_HREF,
	type VulnSelection,
	vulnHref,
	vulnsKey,
} from "./queries";
import "../maintenance.css";

const FILTER_SEVERITIES: VulnSeverity[] = ["critical", "high", "medium", "low"];

const plural = (n: number, one: string, many = `${one}s`) =>
	`${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** What the scan line says about the database: nothing when it is fine, a banner when it is old, missing or broken. */
function DbBanner({ status }: { status: VulnScanStatus }) {
	const { db } = status;
	switch (db.state) {
		case "old":
			return (
				<Banner
					kind="warn"
					title={`The vulnerability database is ${db.ageDays} days old`}
				>
					neod updates it at 02:30 every night. Check that this host can reach
					the internet.
				</Banner>
			);
		case "too-old":
			return (
				<Banner
					kind="warn"
					title={`The vulnerability database is ${db.ageDays} days old`}
				>
					Scans are paused until it is updated. Scan now updates it first.
				</Banner>
			);
		case "missing":
			return (
				<Banner kind="info" title="The vulnerability database is not here yet">
					Scan now downloads it first.
				</Banner>
			);
		case "error":
			return (
				<Banner kind="error" title="The scanner does not answer">
					{db.message ?? "Unknown error."}
				</Banner>
			);
		default:
			return null;
	}
}

/** A scanner job whose log is on show: the one that runs, or the one that ran last until the owner hides it. */
type ShownLog = { id: string; title: string };

const LOG_TITLE: Record<string, string> = {
	"vuln.db.update": "Updating the vulnerability database",
};
const logTitle = (kind: string) => LOG_TITLE[kind] ?? "Scanning";

function ScanLine({
	status,
	onScan,
	starting,
	log,
	desktop,
	onLog,
}: {
	status: VulnScanStatus;
	onScan: () => void;
	starting: boolean;
	log: ShownLog | null;
	desktop: boolean;
	/** On a phone the log opens in a sheet; on a desktop it is shown under the line, and this hides it. */
	onLog: () => void;
}) {
	const { lastRun, active, db } = status;
	const scanning = active !== null || starting;
	return (
		<div className="mx-toolbar" data-testid="mx-scanline">
			<span>
				{scanning ? (
					<>
						<Icon name="loader" size="sm" spin /> Scanning…
					</>
				) : lastRun ? (
					<>
						Last scan {ageText(lastRun.endedAt ?? lastRun.startedAt)} · database
						from {dbAgeText(db.ageDays)} · {plural(lastRun.packages, "package")}{" "}
						in {plural(lastRun.targets, "target")}
					</>
				) : (
					"No scan yet"
				)}
			</span>
			{log && (!desktop || !scanning) ? (
				<Button variant="ghost" size="sm" onClick={onLog}>
					{desktop ? "Hide log" : "Log"}
				</Button>
			) : null}
			<Button
				icon="refresh"
				loading={scanning}
				disabled={scanning || db.state === "not-installed"}
				onClick={onScan}
			>
				Scan now
			</Button>
		</div>
	);
}

/** Targets a scan did not look at, with the reason: "not scanned" is never read as "clean". */
function NotCovered({ status }: { status: VulnScanStatus }) {
	if (status.notCovered.length === 0) return null;
	return (
		<p className="help" data-testid="mx-notcovered">
			Not covered:{" "}
			{status.notCovered.map((t) => `${t.name} (${t.reason})`).join(" · ")}
		</p>
	);
}

/** Targets the last scan could not scan are never shown as clean. */
function Failures({ status }: { status: VulnScanStatus }) {
	const failures = status.failures;
	if (failures.length === 0) return null;
	return (
		<Banner
			kind="warn"
			title={`${plural(failures.length, "target")} could not be scanned`}
		>
			{failures.map((f) => `${f.name}: ${f.error}`).join(" · ")}
		</Banner>
	);
}

/**
 * The Vulnerabilities tab: what the scanner found in the host, the Debian VMs and the images, grouped by how far each
 * target reaches, with where the fix is (docs/design/desktop-mocks/a/maintenance-demo.html).
 */
export function VulnsTab({
	selection,
}: {
	busy: boolean;
	/** The finding the address names, in a native app. */
	selection?: VulnSelection | null;
}) {
	const desktop = useWideLayout();
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const restore = useRestore();
	const [fixOnly, setFixOnly] = useState(true);
	const [severities, setSeverities] = useState<VulnSeverity[]>([]);
	const [showIgnored, setShowIgnored] = useState(false);
	// The selected finding. In a native app it is in the address (`/maintenance/vulnerabilities/<cve>?kind=&ref=`): a deep link
	// opens it, and a compact frame shows it as a screen of its own. In the classic layout it is state of this tab.
	const native = useAppHost() !== null;
	const go = useGo();
	const [local, setLocal] = useState<VulnSelection | null>(selection ?? null);
	const selected = native ? (selection ?? null) : local;
	const setSelected = (next: VulnSelection | null) => {
		if (native) go(next ? vulnHref(next) : VULNS_HREF);
		else setLocal(next);
	};
	const [ignoring, setIgnoring] = useState<{
		sel: VulnSelection;
		name: string;
	} | null>(null);
	const [starting, setStarting] = useState(false);
	const [log, setLog] = useState<ShownLog | null>(null);
	const [logSheet, setLogSheet] = useState(false);

	const status = useScanStatus();
	const active = status.data?.active ?? null;
	const scanning = active !== null;
	// the log of the job that runs, and it stays (Done or Failed) until the owner hides it
	const activeId = active?.jobId ?? null;
	const activeKind = active?.kind ?? "";
	useEffect(() => {
		if (activeId) setLog({ id: activeId, title: logTitle(activeKind) });
	}, [activeId, activeKind]);
	const list = useVulnList({ fixOnly, severities, showIgnored }, scanning);
	// a scan that ends has changed the findings and the counts of the overview: both are read at once
	useRefreshWhenDone(scanning, [vulnsKey, overviewKey]);

	async function scan() {
		setStarting(true);
		try {
			const result = await retryAfterConfirm(() =>
				trpcClient.maintenance.scan.run.mutate({}),
			);
			if (result.queued)
				toast("Another scan is running", { sub: "This one follows it." });
			else if (result.jobId)
				setLog({
					id: result.jobId,
					title: result.withDbUpdate
						? "Updating the vulnerability database"
						: "Scanning",
				});
			await queryClient.invalidateQueries({ queryKey: scanStatusKey });
		} catch (cause) {
			toast("The scan did not start", {
				kind: "error",
				sub: errorText(cause),
			});
		} finally {
			setStarting(false);
		}
	}

	if (status.isError)
		return (
			<Banner kind="error" title="Could not load the scan status">
				{errorText(status.error)}
			</Banner>
		);
	if (!status.data) return <Skeleton kind="rows" lines={4} />;
	const s = status.data;

	if (s.db.state === "not-installed")
		return (
			<Empty
				icon="shield-check"
				title="Scanner not installed"
				text="neod scans with Trivy, which the installer puts on this host. Run the installer again to add it."
			/>
		);
	if (
		!s.lastRun &&
		s.findings === 0 &&
		s.failures.length === 0 &&
		s.notCovered.length === 0 &&
		!s.active &&
		!starting
	)
		return (
			<>
				<DbBanner status={s} />
				<Empty
					icon="shield-check"
					title="No scan has run yet"
					text={`The first scan runs tonight at ${formatClock("03:00")}. Scan now looks at every target now.`}
					actions={
						<Button variant="primary" onClick={() => void scan()}>
							Scan now
						</Button>
					}
				/>
			</>
		);
	if (list.isError && !list.data)
		return (
			<Banner kind="error" title="Could not load the findings">
				{errorText(list.error)}
			</Banner>
		);

	const groups = list.data?.groups ?? [];
	const open = selected !== null;
	const toggle = (sev: VulnSeverity) =>
		setSeverities((cur) =>
			cur.includes(sev) ? cur.filter((x) => x !== sev) : [...cur, sev],
		);
	const select = (row: VulnListRow) => {
		const sel = selectionOf(row);
		setSelected(
			selected &&
				selected.cve === sel.cve &&
				selected.kind === sel.kind &&
				selected.ref === sel.ref
				? null
				: sel,
		);
	};
	const tables = groups.map((g) => (
		<section key={g.tier} aria-label={TIER_LABEL[g.tier]}>
			<h3 className="mx-grp" title={TIER_HINT[g.tier]}>
				<b>{TIER_LABEL[g.tier]}</b>
				<span className="dim">{g.rows.length}</span>
			</h3>
			<FindingsTable
				rows={g.rows}
				selected={selected}
				narrow={open && desktop}
				onSelect={select}
				onIgnore={(row) =>
					setIgnoring({ sel: selectionOf(row), name: row.targetName })
				}
				onRestore={(row) => void restore(selectionOf(row))}
			/>
		</section>
	));
	const fixedSince = list.data?.fixedSince ?? [];

	return (
		<div className="mx-vulns">
			<DbBanner status={s} />
			<Failures status={s} />
			<ScanLine
				status={s}
				onScan={() => void scan()}
				starting={starting}
				log={log}
				desktop={desktop}
				onLog={() => (desktop ? setLog(null) : setLogSheet(true))}
			/>
			<NotCovered status={s} />
			{log && desktop ? (
				<RunLog
					key={log.id}
					source={{ kind: "job", id: log.id, title: log.title }}
				/>
			) : null}
			{log && !desktop && logSheet ? (
				<Dialog
					open
					onOpenChange={(o) => !o && setLogSheet(false)}
					title={log.title}
					size="lg"
					footer={null}
				>
					<RunLog
						key={log.id}
						source={{ kind: "job", id: log.id, title: log.title }}
					/>
				</Dialog>
			) : null}
			<div className="mx-filters">
				<Chip pressed={fixOnly} onClick={() => setFixOnly(!fixOnly)}>
					Fix available
				</Chip>
				<span className="sep" />
				<span className="lbl">Severity</span>
				{FILTER_SEVERITIES.map((sev) => (
					<Chip
						key={sev}
						pressed={severities.includes(sev)}
						onClick={() => toggle(sev)}
					>
						{SEV_LABEL[sev]}
					</Chip>
				))}
				<span className="sep" />
				<Chip
					pressed={showIgnored}
					onClick={() => setShowIgnored(!showIgnored)}
				>
					Show ignored
				</Chip>
			</div>

			{selected && desktop ? (
				<div className="mx-vsplit">
					<div className="mx-vlist">{tables}</div>
					<aside className="mx-cve" aria-label={selected.cve}>
						<div className="mx-cve-h">
							<span>{selected.cve}</span>
							<Button
								variant="ghost"
								iconOnly
								icon="x"
								aria-label="Close"
								onClick={() => setSelected(null)}
							/>
						</div>
						<CveDetail
							sel={selected}
							onIgnore={(view) =>
								setIgnoring({ sel: selected, name: view.target.name })
							}
						/>
					</aside>
				</div>
			) : (
				tables
			)}

			{selected && !desktop ? (
				<Dialog
					open
					onOpenChange={(o) => !o && setSelected(null)}
					title={selected.cve}
					size="lg"
					flush
					footer={null}
				>
					<div className="mx-cve is-sheet">
						<CveDetail
							sel={selected}
							onIgnore={(view) =>
								setIgnoring({ sel: selected, name: view.target.name })
							}
						/>
					</div>
				</Dialog>
			) : null}

			{fixedSince.length > 0 ? (
				<section
					className="mx-fixedsince"
					aria-label="Fixed since the last scan"
				>
					<h4 className="mx-h">Fixed since the last scan</h4>
					<ul>
						{fixedSince.map((f) => (
							<li key={`${f.targetKind}:${f.targetRef}:${f.pkg}:${f.cve}`}>
								<span className="mono">{f.cve}</span> in{" "}
								<span className="mono">{f.pkg}</span> on {f.targetName}
								<span className="dim"> · {timeAgo(f.at)}</span>
							</li>
						))}
					</ul>
				</section>
			) : null}

			{ignoring ? (
				<IgnorePopover
					target={ignoring.sel}
					targetName={ignoring.name}
					onClose={() => setIgnoring(null)}
				/>
			) : null}
		</div>
	);
}
