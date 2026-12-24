import {
	ENCRYPT_IN_PLACE_INTRO,
	ENCRYPT_IN_PLACE_SSD_NOTE,
	ENCRYPT_IN_PLACE_TITLE,
	type EncryptionStatus,
	encryptInPlaceSteps,
	isUnreadableSplitCheck,
	pinnedImageOk,
	reencryptLine,
	UNLOCK_BUILD,
	UNREADABLE_FILE_REMEDY,
	unlockBuildFailure,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/empty";
import { Kv, type KvItem } from "@/components/ui/kv";
import { Progress } from "@/components/ui/progress";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { isJobFailure, useJob } from "@/features/docker/JobLog";
import { formatBytes, formatDateTime } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { isJobFinal } from "@/lib/use-watch-job";
import { errorText } from "./format";
import { useGatewayStatus } from "./network/queries";

export const ENCRYPTION_QUERY_KEY = ["encryption", "status"] as const;

/**
 * What a host that is not encrypted can do (docs/encrypt-in-place.md): the steps of the in-place encryption with the commands to run at the host.
 * There is no button: every step needs a person at the box (two reboots, a password at the console, the unlock page or ssh).
 */
function EncryptHelp() {
	return (
		<section className="stack-8" aria-label={ENCRYPT_IN_PLACE_TITLE}>
			<div className="t12 muted">{ENCRYPT_IN_PLACE_TITLE}</div>
			<p>{ENCRYPT_IN_PLACE_INTRO}</p>
			<ol className="stack-8" style={{ margin: 0, paddingLeft: 20 }}>
				{encryptInPlaceSteps().map((step) => (
					<li key={step.title}>
						<strong>{step.title}.</strong> {step.text}
						{step.command !== null ? (
							<div>
								<code className="mono">{step.command}</code>
							</div>
						) : null}
					</li>
				))}
			</ol>
			<div className="t12 muted">{ENCRYPT_IN_PLACE_SSD_NOTE}</div>
		</section>
	);
}

/**
 * What an in-place encryption has started: the armed request, the refusal with its reason, and (before the host counts as encrypted, so the
 * kernel list is not there to say it) a split of /boot that is not finished. These exist while there is no preboot.conf yet.
 */
function InplaceBanners({
	s,
	splitUnfinished = false,
}: {
	s: EncryptionStatus;
	splitUnfinished?: boolean;
}) {
	const split = splitUnfinished
		? s.initramfs.find((c) => c.kernel === "boot-split" && !c.ok)
		: undefined;
	return (
		<>
			{s.inplaceStep === "encrypt-requested" ? (
				<Banner
					kind="warn"
					title="The system disk will be encrypted at the next reboot"
				>
					At the next reboot the host stops at the unlock page and waits for a
					new password. Nothing starts without it.
				</Banner>
			) : null}
			{s.inplaceStep === "split-requested" ? (
				<Banner
					kind="warn"
					title="The boot partition will be split at the next reboot"
				>
					At the next reboot the host makes the root file system smaller and
					splits /boot. It needs no password, takes a few minutes and must not
					be interrupted.
				</Banner>
			) : null}
			{s.inplaceStep === "encrypt-refused" ||
			s.inplaceStep === "split-refused" ? (
				<Banner
					kind="warn"
					title="Encrypting the system disk was refused; the host boots as before"
				>
					{s.inplaceReason ?? "The step record gives no reason."} Nothing was
					encrypted.
				</Banner>
			) : null}
			{split && isUnreadableSplitCheck(split) ? (
				<Banner
					kind="error"
					title="A file of the in-place encryption cannot be read"
				>
					{split.missing[0]}. {UNREADABLE_FILE_REMEDY}
				</Banner>
			) : split ? (
				<Banner kind="error" title="The boot partition split is not finished">
					{split.missing.slice(0, 2).join("; ") ||
						"The split of /boot did not complete."}{" "}
					Do not reboot until it is finished: run sudo neo-preboot inplace
					finish.
				</Banner>
			) : null}
		</>
	);
}

/** Settings > Sign-in security: whether the system disk is encrypted at boot, how the host is unlocked, and whether the unlock environment is whole. */
export function EncryptionCard() {
	const status = useQuery({
		queryKey: ENCRYPTION_QUERY_KEY,
		queryFn: () => trpcClient.encryption.status.query(),
		// a running encryption pass moves; the rest changes only when someone changes it
		refetchInterval: (q) =>
			q.state.data?.reencrypt?.state === "running" ? 5_000 : 30_000,
	});
	const gateway = useGatewayStatus(status.data?.configured === true);
	const retryAfterConfirm = useRetryAfterConfirm();
	const [jobId, setJobId] = useState<string | null>(null);
	const [starting, setStarting] = useState(false);
	const [startError, setStartError] = useState<string>();
	const { job, linkError } = useJob(jobId, {
		invalidate: [ENCRYPTION_QUERY_KEY, ["attention"]],
	});

	if (status.isPending) return <Skeleton kind="rows" lines={3} />;
	if (status.isError)
		return (
			<section aria-label="Encryption">
				<Card
					title="Encryption"
					subtitle="Whether the system disk is encrypted at boot."
				>
					<Banner kind="error" title="Could not read the encryption status">
						{errorText(status.error)}
					</Banner>
				</Card>
			</section>
		);
	const s = status.data;
	const running = jobId !== null && !isJobFinal(job);

	const rebuild = async () => {
		setStarting(true);
		setStartError(undefined);
		try {
			const started = await retryAfterConfirm(() =>
				trpcClient.encryption.refresh.mutate(),
			);
			setJobId(started.jobId);
		} catch (cause) {
			setStartError(errorText(cause));
		} finally {
			setStarting(false);
		}
	};

	if (!s.configured)
		return (
			<section aria-label="Encryption">
				<Card
					title="Encryption"
					subtitle="Whether the system disk is encrypted at boot, so that nobody can read it without the password."
				>
					<div className="stack-16">
						<InplaceBanners s={s} splitUnfinished />
						<Kv
							items={[
								{
									k: "Encrypted at boot",
									value: (
										<Badge kind="outline" sq>
											Off
										</Badge>
									),
								},
							]}
						/>
						<EncryptHelp />
					</div>
				</Card>
			</section>
		);

	const panel = gateway.data?.panelUrl ?? null;
	// an image that is only outdated is not "incomplete": the failed build (its cause) is said, or else that it is outdated
	const pinnedOutdated =
		// `?.`: an older server (a tab left open over a rollback) does not send the list
		s.pinnedKernel !== null &&
		s.outdatedKernels?.includes(s.pinnedKernel) === true;
	const incomplete =
		s.broken === null &&
		!pinnedOutdated &&
		!pinnedImageOk(s.pinnedKernel, s.initramfs);
	// no part is missing from the image in use, but the last build failed: it no longer matches this system
	const buildFailed =
		s.broken === null && !incomplete ? unlockBuildFailure(s.initramfs) : null;
	const outdated = s.broken === null && pinnedOutdated && buildFailed === null;
	const kernels = s.initramfs.filter((c) => c.kernel !== UNLOCK_BUILD);
	const items: KvItem[] = [
		{
			k: "Encrypted at boot",
			value: (
				<Badge kind={s.broken === null ? "success" : "error"} sq>
					{s.broken === null ? "On" : "Needs attention"}
				</Badge>
			),
		},
		{ k: "Device", value: deviceText(s), mono: true },
		{
			k: "Unlock",
			value: `The lock page${panel ? ` at ${panel}` : ""}, ssh port ${s.sshPort}, or the console`,
		},
		{
			k: "Tailscale while locked",
			value:
				s.tailscale === "host" ? "A separate node, only for unlocking" : "Off",
		},
		{
			k: "Recovery key",
			value: !s.recoveryKeyPresent
				? "Not on this host. Header backups and the recovery kit need it."
				: s.recoveryKeyUnseen
					? "Not written down yet: run sudo neo-unlock recovery-kit on the host"
					: "Kept on this host; you have seen it",
		},
		{
			k: "Header backup",
			value: (
				<a href="/backups/storage" className="link">
					See the header backups
				</a>
			),
		},
	];

	return (
		<section aria-label="Encryption">
			<Card
				title="Encryption"
				subtitle="The system disk is encrypted. After a reboot the host waits for the password."
				actions={
					<Button
						size="sm"
						icon="refresh"
						loading={starting || running}
						disabled={starting || running}
						onClick={() => void rebuild()}
					>
						Rebuild now
					</Button>
				}
			>
				<div className="stack-16">
					{s.broken !== null ? (
						<Banner kind="error" title="The encryption settings cannot be read">
							{s.broken}. The host is treated as encrypted. Do not reboot until
							/etc/neo/preboot.conf is fixed.
						</Banner>
					) : null}
					{incomplete ? (
						<Banner
							kind="error"
							title="The unlock environment is incomplete: do not reboot"
						>
							A reboot now would need a keyboard at the box. Press Rebuild now,
							or run sudo neo-preboot refresh --now on the host.
						</Banner>
					) : null}
					{buildFailed !== null ? (
						<Banner
							kind="error"
							title="The unlock environment is not rebuilt: do not reboot"
						>
							Reason: {buildFailed}.{" "}
							{pinnedOutdated
								? "The image that boots next is outdated and may still hold what was taken away (such as a removed ssh key). "
								: null}
							A reboot is held back until every image is built and passes its
							check. If something failed, repair it, then press Rebuild now.
						</Banner>
					) : null}
					{outdated ? (
						<Banner
							kind="error"
							title="The unlock environment is outdated: do not reboot"
						>
							The kernel that boots next ({s.pinnedKernel}) has an unlock
							environment that was not rebuilt after its inputs changed: it may
							still hold what was taken away, such as a removed ssh key. A
							reboot is held back. Press Rebuild now, or run sudo neo-preboot
							refresh --now on the host.
						</Banner>
					) : null}
					<InplaceBanners s={s} />
					<Kv items={items} />
					{s.reencrypt &&
					(s.reencrypt.state === "running" ||
						s.reencrypt.state === "paused") ? (
						<ReencryptBar re={s.reencrypt} />
					) : s.reencrypt?.state === "failed" ? (
						<Banner
							kind="error"
							title="Encrypting the disk stopped with an error"
						>
							Part of the disk may not be encrypted yet.{" "}
							{reencryptLine(s.reencrypt)}
						</Banner>
					) : s.reencrypt?.state === "done" ? (
						<Banner kind="success" title="The whole disk is encrypted">
							{reencryptLine(s.reencrypt)} Make a header backup now if you have
							not yet.
						</Banner>
					) : null}
					<div>
						<div className="t12 muted">Unlock environment per kernel</div>
						<ul
							className="enc-kernels"
							aria-label="Unlock environment per kernel"
							style={{ listStyle: "none", margin: "4px 0 0", padding: 0 }}
						>
							{kernels.length === 0 ? (
								<li>No check has run yet. Press Rebuild now.</li>
							) : (
								kernels.map((c) => (
									<li
										key={c.kernel}
										style={{
											display: "flex",
											flexWrap: "wrap",
											alignItems: "center",
											gap: "0 8px",
											padding: "2px 0",
										}}
									>
										<Icon name={c.ok ? "check-circle" : "x-circle"} size="sm" />{" "}
										<span className="mono">{c.kernel}</span>
										{c.kernel === s.pinnedKernel ? (
											<Badge kind="outline" sq>
												boots next
											</Badge>
										) : null}
										<span className="t12 muted">
											{" "}
											built {formatDateTime(c.builtAt)}
											{c.ok
												? ""
												: `, ${s.outdatedKernels?.includes(c.kernel) ? "" : "missing: "}${c.missing.join("; ") || "something"}`}
										</span>
									</li>
								))
							)}
						</ul>
						{s.grubSavedEntry ? (
							<div className="t12 muted">
								Boot entry: <span className="mono">{s.grubSavedEntry}</span>
							</div>
						) : null}
					</div>
					{startError ? (
						<Banner kind="error" title="Could not start the rebuild">
							{startError}
						</Banner>
					) : null}
					{jobId !== null ? (
						<Banner
							kind={
								isJobFailure(job)
									? "error"
									: job?.state === "succeeded"
										? "success"
										: "info"
							}
							title={
								isJobFailure(job)
									? "The unlock environment was not rebuilt"
									: job?.state === "succeeded"
										? "The unlock environment was rebuilt"
										: "Rebuilding the unlock environment"
							}
						>
							{linkError ?? job?.message ?? "Starting"}
						</Banner>
					) : null}
				</div>
			</Card>
		</section>
	);
}

function deviceText(s: EncryptionStatus): string {
	if (!s.device) return "Could not be read";
	const d = s.device;
	return `${d.partUuid.slice(0, 8)} · ${d.cipher} · ${d.keySize}-bit key · ${d.pbkdf}`;
}

function ReencryptBar({
	re,
}: {
	re: NonNullable<EncryptionStatus["reencrypt"]>;
}) {
	const percent =
		re.bytesTotal > 0
			? Math.min(99, Math.floor((100 * re.bytesDone) / re.bytesTotal))
			: 0;
	return (
		<div>
			<Progress
				value={percent}
				label={
					re.state === "paused" ? "Encryption paused" : "Encrypting the disk"
				}
				right={`${percent} %`}
			/>
			<div className="t12 muted">
				{formatBytes(re.bytesDone)} of {formatBytes(re.bytesTotal)}
			</div>
			<div className="t12 muted">{reencryptLine(re)}</div>
		</div>
	);
}
