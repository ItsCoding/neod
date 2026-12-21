import type { NeoUpdateSummary } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Kv } from "@/components/ui/kv";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { formatBytes, formatDateTime } from "@/features/machines/format";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { neoUpdateKey } from "./neoUpdateQueries";
import { ReleaseNotes } from "./ReleaseNotes";
import { CHANNEL_NAME, signedByLine } from "./releaseText";

/**
 * A build that waits for the owner's go: one the owner uploaded (checked against a key this host trusts, shown with its channel
 * and key before anything is installed; the version is typed to confirm, because it is root code from a file) or one the feed
 * downloaded whose installation did not finish ("Try again": the owner already chose it with Update now, so a click is enough).
 */
export function PendingCard({ summary }: { summary: NeoUpdateSummary }) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const [confirming, setConfirming] = useState(false);
	const [busy, setBusy] = useState(false);
	const delta = summary.migrations - summary.runningMigrations;
	const fromFeed = summary.source === "feed";
	const published = Date.parse(summary.published);

	const install = async () => {
		setBusy(true);
		// A refusal reaches the confirm dialog, which stays open and shows it.
		try {
			await retryAfterConfirm(() =>
				trpcClient.neoUpdate.install.mutate({ confirm: summary.version }),
			);
			await queryClient.invalidateQueries({ queryKey: neoUpdateKey });
		} finally {
			setBusy(false);
		}
	};
	const discard = async () => {
		try {
			await retryAfterConfirm(() => trpcClient.neoUpdate.discard.mutate());
			await queryClient.invalidateQueries({ queryKey: neoUpdateKey });
		} catch (error) {
			if (!(error instanceof ConfirmCancelledError))
				toast("Could not discard", { kind: "error", sub: errorText(error) });
		}
	};

	return (
		<Card
			title={`Ready to install ${summary.version}`}
			subtitle={
				fromFeed
					? "Downloaded and checked, but not installed. Nothing on this host was changed by the download."
					: "The signature is valid and the file is a complete release for this host."
			}
			footer={
				<div className="row g8 wrap-f">
					<Button
						variant="primary"
						disabled={busy}
						onClick={() => setConfirming(true)}
					>
						{fromFeed ? "Try again…" : `Install ${summary.version}…`}
					</Button>
					<Button
						variant="ghost"
						disabled={busy}
						onClick={() => void discard()}
					>
						Discard
					</Button>
				</div>
			}
		>
			<Kv
				items={[
					{ k: "Version", value: summary.version, mono: true },
					{
						k: "Channel",
						value: (
							<Badge kind="outline">{CHANNEL_NAME[summary.channel]}</Badge>
						),
					},
					{
						k: "Signed by",
						value: signedByLine(summary.channel, summary.keyId),
					},
					{ k: "Built for", value: summary.arch },
					...(Number.isNaN(published)
						? []
						: [{ k: "Published", value: formatDateTime(published) }]),
					{
						k: "File",
						value: `${summary.fileName} (${formatBytes(summary.sizeBytes)})`,
					},
					{
						k: "SHA-256",
						value: summary.sha256,
						mono: true,
						copy: summary.sha256,
					},
					{
						k: "Database migrations",
						value:
							delta === 0
								? `${summary.migrations} (the same as now)`
								: `${summary.runningMigrations} now, ${summary.migrations} in this release`,
					},
				]}
			/>
			{summary.notes !== "" ? (
				<div className="mt12">
					<ReleaseNotes notes={summary.notes} />
				</div>
			) : null}
			{delta > 0 ? (
				<div className="mt12">
					<Banner
						kind="info"
						title={`${delta} new database migration${delta === 1 ? "" : "s"}`}
					>
						The database is migrated when the new release starts. neod copies it
						first and keeps the last 3 copies, so a rollback can put the old
						data back.
					</Banner>
				</div>
			) : null}
			{delta < 0 ? (
				<div className="mt12">
					<Banner
						kind="warn"
						title="This release has fewer migrations than the database"
					>
						It is older than the release that runs now and may not be able to
						read the database. Go on only if you know why.
					</Banner>
				</div>
			) : null}
			<ConfirmDialog
				open={confirming}
				onOpenChange={setConfirming}
				title={`Install ${summary.version}?`}
				confirmLabel={fromFeed ? "Try again" : "Install update"}
				{...(fromFeed ? {} : { confirmText: summary.version })}
				message={
					fromFeed ? (
						<>
							neod installs the build it already downloaded and checked, as
							root. It copies its database first and restarts, and this page
							reconnects. If the new release does not come up healthy, neod goes
							back to {summary.runningVersion} by itself.
						</>
					) : (
						<>
							The installer of this release runs as root on this host and
							replaces the running neod. It is signed with a key this host
							trusts ({CHANNEL_NAME[summary.channel]}, {summary.keyId}), but it
							is still root code from the file you uploaded: install only a
							release you built or trust. neod copies its database first,
							restarts, and this page reconnects. Machines, containers and
							terminal sessions keep running. Type the version to confirm.
						</>
					)
				}
				onConfirm={install}
			/>
		</Card>
	);
}
