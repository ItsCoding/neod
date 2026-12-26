import { docsUrl, type NeoUpdateCheck } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Kv } from "@/components/ui/kv";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { formatBytes, formatDateTime } from "@/features/machines/format";
import { trpcClient } from "@/lib/trpc";
import { neoUpdateKey } from "./neoUpdateQueries";
import { ReleaseNotes } from "./ReleaseNotes";
import {
	behindText,
	blockedText,
	CHANNEL_NAME,
	signedByLine,
} from "./releaseText";
import { SkippedNotes } from "./SkippedNotes";

/** The user page that explains what the keys are and that only root on the host can trust another one (`docs/updates.md`). */
const KEYS_DOCS = docsUrl("updates#how-keys-work");

/**
 * What the last look at the feed found, one state at a time: a build to install ("Update now" and "Later"), a channel whose
 * newest build is older than the one that runs (neod stays where it is), a build the signature rules refused (said in words, with
 * no notes and nothing to click that would install it), or a look that failed. Nothing here installs a build that did not pass.
 */
export function OfferCard({
	check,
	running,
}: {
	check: NeoUpdateCheck | null;
	running: string;
}) {
	const [later, setLater] = useState<string | null>(null);
	if (!check) return null;
	if (!check.ok)
		return (
			<Banner kind="warn" title="Could not look for new builds">
				{check.error ?? "GitHub did not answer. Try again later."}
			</Banner>
		);
	const blocked = blockedText(check, running);
	const candidate = check.candidate;
	return (
		<div className="stack-16">
			{blocked ? (
				<Banner
					kind={
						check.blocked === "signature-invalid" || check.blocked === "no-key"
							? "error"
							: "warn"
					}
					title={blocked.title}
				>
					{blocked.text}
					{blocked.docs ? (
						<>
							{" "}
							<a href={KEYS_DOCS} target="_blank" rel="noreferrer">
								How keys work
							</a>
							.
						</>
					) : null}
				</Banner>
			) : null}
			{check.behind ? (
				<Banner kind="info" title="neod stays on this version">
					{behindText(running, check.behind)}
				</Banner>
			) : null}
			{candidate && later === candidate.version ? (
				<Banner
					kind="info"
					title={`neod ${candidate.version} is available`}
					action={
						<Button size="sm" onClick={() => setLater(null)}>
							Show
						</Button>
					}
				/>
			) : candidate ? (
				<Offer
					candidate={candidate}
					running={running}
					onLater={() => setLater(candidate.version)}
				/>
			) : null}
		</div>
	);
}

function Offer({
	candidate,
	running,
	onLater,
}: {
	candidate: NonNullable<NeoUpdateCheck["candidate"]>;
	running: string;
	onLater: () => void;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [confirming, setConfirming] = useState(false);
	const published = Date.parse(candidate.published);

	const update = async () => {
		await retryAfterConfirm(() =>
			trpcClient.neoUpdate.update.mutate({ version: candidate.version }),
		);
		await queryClient.invalidateQueries({ queryKey: neoUpdateKey });
	};

	return (
		<Card
			title={`neod ${candidate.version} is available`}
			subtitle={candidate.security ? "It contains security fixes." : undefined}
			footer={
				<div className="row g8 wrap-f">
					<Button variant="primary" onClick={() => setConfirming(true)}>
						Update now
					</Button>
					<Button variant="ghost" onClick={onLater}>
						Later
					</Button>
				</div>
			}
		>
			<Kv
				items={[
					{ k: "Version", value: candidate.version, mono: true },
					{
						k: "Channel",
						value: (
							<span className="row g6 wrap-f">
								<Badge kind="outline">{CHANNEL_NAME[candidate.channel]}</Badge>
								{candidate.security ? (
									<Badge kind="warn">Security</Badge>
								) : null}
							</span>
						),
					},
					...(Number.isNaN(published)
						? []
						: [{ k: "Published", value: formatDateTime(published) }]),
					{ k: "Download", value: formatBytes(candidate.size) },
					{
						k: "Signed",
						value: signedByLine(candidate.channel, candidate.keyId),
					},
				]}
			/>
			{candidate.notes !== "" ? (
				<div className="mt12">
					<ReleaseNotes notes={candidate.notes} />
				</div>
			) : null}
			{candidate.skipped ? (
				<SkippedNotes skipped={candidate.skipped} running={running} />
			) : null}
			<ConfirmDialog
				open={confirming}
				onOpenChange={setConfirming}
				title={`Update to ${candidate.version}?`}
				confirmLabel="Update now"
				message={
					<>
						neod downloads {candidate.version} ({formatBytes(candidate.size)}),
						checks its signature, copies its database, and installs it as root.
						neod restarts and this page reconnects; machines, containers and
						terminal sessions keep running. If the new release does not come up
						healthy, neod comes back by itself on {running} with the database
						copy put back.
					</>
				}
				onConfirm={update}
			/>
		</Card>
	);
}
