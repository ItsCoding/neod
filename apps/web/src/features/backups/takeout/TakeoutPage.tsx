import { TAKEOUT_ERROR_TEXT, type TakeoutView } from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/empty";
import { Tabs } from "@/components/ui/tabs";
import { HeroCard } from "@/features/native/HeroCard";
import { errorText } from "@/lib/errors";
import { formatDate } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { BackupsFrame } from "../shell/BackupsFrame";
import { formatBytes, useZone } from "../shell/format";
import { DuplicatesTab } from "./DuplicatesTab";
import { FoldersDialog } from "./FoldersDialog";
import { ImportTab } from "./ImportTab";
import { useTakeout, useTakeoutCall, useTakeoutParts } from "./queries";
import { RepairTab } from "./RepairTab";
import { ReportTab } from "./ReportTab";

const count = (n: number) => n.toLocaleString("en-US");

/** The status line of the hero (spec 11.2). */
export function statusLine(
	view: TakeoutView,
	zone: string | undefined,
): string {
	const { settings, active, lastImport, survey } = view;
	if (!settings) return "Not set up";
	if (active) {
		const p = active.progress;
		if (active.kind === "survey") return "Looking at the folder";
		if (active.kind === "audit") return "Building the report";
		if (active.kind === "plan") return "Making the preview";
		if (active.kind === "apply") return "Repairing";
		if (active.kind === "undo") return "Taking the repair back";
		if (active.kind === "close") return "Closing the repair";
		if (active.kind === "duplicates") return "Asking Immich about duplicates";
		return p?.part !== null && p?.parts !== null && p
			? `Importing: part ${p.part} of ${p.parts}, ${count(p.done)}${p.total ? ` of about ${count(p.total)}` : ""} files`
			: "Importing";
	}
	if (lastImport?.error)
		return `Stopped: ${TAKEOUT_ERROR_TEXT[lastImport.error.code].replace(/\.$/, "")}`;
	if (lastImport)
		return `Imported ${formatDate(lastImport.at, zone)}: ${count(lastImport.counts.files)} files, ${formatBytes(lastImport.counts.bytes)}`;
	if (survey)
		return survey.newParts > 0
			? `Ready to import ${count(survey.newParts)} ${survey.newParts === 1 ? "part" : "parts"}`
			: "Nothing new to import";
	return "Folders chosen. Look at the folder next";
}

const STEPS = [
	"In Google Takeout, choose only Google Photos, file type .zip, size 50 GB.",
	"Download every part with your browser into one folder on a NAS share.",
	"Choose that folder here, and a folder for neod's copy.",
	"Import.",
];

function NotSetUp({ onChoose }: { onChoose: () => void }) {
	return (
		<Card
			title="Import your Google Photos"
			subtitle="neod keeps its own copy of the photos in your Takeout. Your Takeout files are never changed."
			actions={
				<Button variant="primary" icon="folder" onClick={onChoose}>
					Choose folders…
				</Button>
			}
		>
			<ol className="bk-help stack-8" aria-label="How to start">
				{STEPS.map((step) => (
					<li key={step}>{step}</li>
				))}
			</ol>
			<p className="bk-help">
				Prefer .zip: Google says .tgz cannot keep non-English file names.
			</p>
		</Card>
	);
}

/** `/backups/photos-import`: the Google Photos import. */
export function TakeoutPage() {
	const zone = useZone();
	const view = useTakeout();
	const data = view.data;
	const set = data?.settings ?? null;
	const parts = useTakeoutParts(set !== null, data?.survey?.at ?? null);
	const [choosing, setChoosing] = useState(false);
	const run = useTakeoutCall((what: "survey" | "import") =>
		what === "survey"
			? trpcClient.backups.takeout.survey.mutate()
			: trpcClient.backups.takeout.import.mutate(),
	);
	const stop = useTakeoutCall(() => trpcClient.backups.takeout.stop.mutate());
	const audit = useTakeoutCall(() => trpcClient.backups.takeout.audit.mutate());
	const [tab, setTab] = useState<"import" | "report" | "repair" | "duplicates">(
		"import",
	);

	if (view.isLoadingError)
		return (
			<BackupsFrame title="Google Photos import">
				<Banner kind="error" title="Could not read the Google Photos import">
					{errorText(view.error)}
				</Banner>
			</BackupsFrame>
		);
	if (!data)
		return (
			<BackupsFrame title="Google Photos import">
				<Card>
					<Skeleton lines={4} />
				</Card>
			</BackupsFrame>
		);
	if (!data.available)
		return (
			<BackupsFrame title="Google Photos import">
				<Banner kind="info" title="Needs Docker">
					{data.reason}
				</Banner>
			</BackupsFrame>
		);
	const running = data.active !== null;
	const imported = data.lastImport !== null && data.lastImport.error === null;
	const noParts = (parts.data?.parts.length ?? 0) === 0;
	return (
		<BackupsFrame title="Google Photos import">
			{set === null ? (
				<NotSetUp onChoose={() => setChoosing(true)} />
			) : (
				<>
					<HeroCard
						back={{ label: "Overview", href: "/backups" }}
						tile={
							<span className="tile tile-lg">
								<Icon name="camera" />
							</span>
						}
						title="Google Photos import"
						sub={statusLine(data, zone)}
						actions={
							<>
								{running ? (
									<Button
										icon="stop"
										loading={stop.isPending}
										onClick={() => stop.mutate(undefined)}
									>
										Stop
									</Button>
								) : (
									<>
										<Button
											variant="primary"
											icon="download"
											loading={run.isPending}
											{...(noParts
												? { disabledReason: "Look at the folder first." }
												: {})}
											onClick={() => run.mutate("import")}
										>
											Import
										</Button>
										<Button
											icon="refresh"
											loading={run.isPending}
											onClick={() => run.mutate("survey")}
										>
											Look at the folder again
										</Button>
									</>
								)}
							</>
						}
						more={[
							{
								label: "Choose folders…",
								icon: "folder",
								disabled: running,
								onSelect: () => setChoosing(true),
							},
						]}
						moreLabel="More actions for the Google Photos import"
					/>
					{run.problem ? (
						<Banner kind="error" title="It did not start">
							{run.problem}
						</Banner>
					) : null}
					<Tabs
						label="Google Photos import sections"
						className="tabs-flush"
						value={tab}
						onValueChange={(id) =>
							setTab(
								id === "report"
									? "report"
									: id === "repair"
										? "repair"
										: id === "duplicates"
											? "duplicates"
											: "import",
							)
						}
						items={[
							{ id: "import", label: "Import" },
							{ id: "report", label: "Report", disabled: !imported },
							{ id: "repair", label: "Repair", disabled: !imported },
							{ id: "duplicates", label: "Duplicates", disabled: !imported },
						]}
					/>
					{!imported ? (
						<p className="bk-help">
							Report, Repair and Duplicates open after the first import.
						</p>
					) : null}
					{tab === "report" && imported ? (
						<ReportTab
							view={data}
							onAudit={() => audit.mutate(undefined)}
							auditing={audit.isPending}
							problem={audit.problem}
						/>
					) : tab === "repair" && imported ? (
						<RepairTab view={data} />
					) : tab === "duplicates" && imported ? (
						<DuplicatesTab view={data} />
					) : (
						<ImportTab
							view={data}
							survey={parts.data}
							loading={parts.isPending}
							error={parts.error}
						/>
					)}
				</>
			)}
			{choosing ? (
				<FoldersDialog settings={set} onClose={() => setChoosing(false)} />
			) : null}
		</BackupsFrame>
	);
}
