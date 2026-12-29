import {
	type DataDiskView,
	headerBackupCommand,
	recoveryKeyCommand,
} from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { errorText } from "@/features/settings/format";
import { useHostInfo } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";
import { dateText } from "../drives/health-format";
import { Command } from "./Command";
import { useRefreshDataDisks } from "./queries";

/**
 * The recovery key of an encrypted disk: what it is for, the command that shows it in the terminal of the server, and the
 * owner's word that it is written down. The page never has the key.
 */
export function RecoveryKey({
	disk,
	blocked,
}: {
	disk: DataDiskView;
	blocked: string | null;
}) {
	const refresh = useRefreshDataDisks();
	const timeZone = useHostInfo().data?.timeZone;
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	if (!disk.recoveryKey) return null;
	const { confirmedAt } = disk.recoveryKey;

	const say = async (written: boolean) => {
		setBusy(true);
		setError(undefined);
		try {
			await trpcClient.disk.data.recoveryKey.mutate({
				slot: disk.slot,
				diskId: disk.diskId,
				written,
			});
			await refresh();
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};
	const failed = error ? (
		<Banner kind="error" title="Not saved">
			{error}
		</Banner>
	) : null;

	if (confirmedAt !== null)
		return (
			<>
				<p className="ddk-line">
					<Icon name="key" size="sm" />
					<span>
						{`You wrote the recovery key down (${dateText(confirmedAt, timeZone)}).`}{" "}
						<button
							type="button"
							className="btn-link"
							disabled={busy || blocked !== null}
							title={blocked ?? undefined}
							onClick={() => void say(false)}
						>
							I do not have it any more
						</button>
					</span>
				</p>
				{failed}
			</>
		);
	return (
		<section
			className="ddk-key"
			aria-label={`Recovery key of ${disk.name}`}
			data-testid="recovery-key"
		>
			<h3>
				<Icon name="key" size="sm" />
				Write down the recovery key
			</h3>
			<p>
				If this server breaks or is stolen, the recovery key is the only thing
				that opens the disk. It cannot be guessed or made again: without it the
				files are lost.
			</p>
			<p>
				neod shows it only in the terminal of the server, never here. Run this
				there, write the key down and keep it away from the server:
			</p>
			<Command line={recoveryKeyCommand(disk.slot)} label="the command" />
			<div>
				<Button
					icon="check"
					loading={busy}
					disabledReason={blocked ?? undefined}
					onClick={() => void say(true)}
				>
					I wrote it down
				</Button>
			</div>
			{failed}
		</section>
	);
}

/**
 * Whether there are safety copies of the part of the disk that its keys are in (the header). Without one, damage to that small
 * part loses the whole disk.
 */
export function HeaderCopies({ disk }: { disk: DataDiskView }) {
	const copies = disk.headerCopies;
	if (!copies) return null;
	const whole = copies.here && copies.share;
	const row = (there: boolean, where: string) => (
		<li className={there ? "is-ok" : "is-warn"}>
			<Icon name={there ? "check" : "alert-triangle"} size="sm" />
			<span>
				{where}: <b>{there ? "there" : "missing"}</b>
			</span>
		</li>
	);
	return (
		<section
			className="ddk-block"
			aria-label={`Safety copies for ${disk.name}`}
		>
			<h3>Safety copies of the disk's lock</h3>
			<ul className="ddk-copies">
				{row(copies.here, "On this server")}
				{row(copies.share, "On the backup share")}
			</ul>
			{whole ? null : (
				<>
					<p className="dim">
						A small part at the start of the disk holds its lock. If that part
						is damaged and there is no copy, the files are lost.{" "}
						{copies.share ? (
							"Make the missing copy in the terminal of the server:"
						) : (
							<>
								The backup share is the one of{" "}
								<NavLink className="btn-link" href="/backups">
									Backups
								</NavLink>
								. When there is one, make the copy in the terminal of the
								server:
							</>
						)}
					</p>
					<Command
						line={headerBackupCommand(disk.slot)}
						label="the command for the copy"
					/>
				</>
			)}
		</section>
	);
}
