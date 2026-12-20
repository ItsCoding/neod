import type { AptCheckResult } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/fields";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { packageSize } from "./labels";
import { aptRunsKey, aptStatusKey } from "./queries";

/** What is about to be installed, and the extra acknowledgement for packages that restart workloads. */
export function UpgradeDialog({
	check,
	onClose,
}: {
	check: AptCheckResult;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [ack, setAck] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const workloads = check.packages.filter((p) => p.restarts !== null);
	const security = check.packages.filter((p) => p.security).length;
	const blocked = workloads.length > 0 && !ack;

	async function install() {
		setBusy(true);
		setError(undefined);
		try {
			await retryAfterConfirm(() =>
				trpcClient.updates.apt.upgrade.mutate({
					acknowledgeWorkloads: ack,
				}),
			);
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: aptStatusKey }),
				queryClient.invalidateQueries({ queryKey: aptRunsKey }),
			]);
			onClose();
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	}

	const count = check.packages.length;
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={`Install ${count} update${count === 1 ? "" : "s"}`}
			subtitle={`${security > 0 ? `${security} security, ` : ""}${check.downloadBytes === null ? "download size unknown" : `${packageSize(check.downloadBytes)} to download`}`}
			icon="download"
			size="md"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant="primary"
						icon="download"
						loading={busy}
						disabled={busy || blocked}
						onClick={() => void install()}
					>
						Install
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<p className="dim">
					Packages are upgraded with{" "}
					<span className="mono">apt-get upgrade</span>: nothing is removed, no
					new package is added, and configuration files you changed are kept. It
					keeps running if you close this page.
					{workloads.length === 0
						? " Machines and containers keep running while it installs."
						: ""}
				</p>
				{workloads.length > 0 ? (
					<>
						<Banner
							kind="warn"
							title="Some of these can restart what runs here"
						>
							Installing them can interrupt running containers, machines or this
							connection for a moment.
						</Banner>
						<ul className="upd-list">
							{workloads.map((p) => (
								<li key={p.name}>
									<b className="mono">{p.name}</b>: {p.restarts}
								</li>
							))}
						</ul>
						<Checkbox
							label="I understand, install them anyway"
							desc="Restarts of the Docker engine, libvirt or the network tunnel can interrupt running containers and sessions for a moment."
							checked={ack}
							onChange={(event) => setAck(event.target.checked)}
						/>
					</>
				) : null}
				{error ? (
					<Banner kind="error" title="Could not start the installation">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
