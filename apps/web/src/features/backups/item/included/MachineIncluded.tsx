import type { BackupItemView, MachineItemConfig } from "@neo/shared";
import { Banner } from "@/components/ui/banner";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/empty";
import { Switch } from "@/components/ui/fields";
import { FIRMWARE_WARNING } from "@/features/backups/shared";
import { useMachineDetail } from "@/features/machines/detail/queries";
import { formatBytes } from "@/lib/format";
import { useConfigChange, useItemConfig } from "../../queries";
import { LoadError } from "../../shell/parts";

/** What a machine's backup holds: its disks (each can be left out), the UEFI and TPM state, and how the copy is made. */
export function MachineIncluded({ item }: { item: BackupItemView }) {
	const config = useItemConfig(item.id);
	const machine = useMachineDetail(item.name);
	const change = useConfigChange(item.id);
	if (config.isError)
		return (
			<LoadError
				title="Could not load what is backed up"
				error={config.error}
				onRetry={() => void config.refetch()}
			/>
		);
	if (config.data?.kind !== "machine")
		return <Skeleton kind="rows" lines={2} />;
	const c: MachineItemConfig & { kind: "machine" } = config.data;
	const disks = machine.data?.disks.filter((d) => !d.readonly) ?? [];
	const hasFirmware = machine.data
		? machine.data.tpm || machine.data.firmware !== "bios"
		: true;
	const toggleDisk = (target: string, on: boolean) => {
		const rest = c.excludeDisks.filter((t) => t !== target);
		change.mutate({
			...c,
			excludeDisks: on ? rest : [...rest, target],
		});
	};
	return (
		<div className="bk-inc">
			<Card
				title="Disks"
				subtitle="Disks that are left out are not part of the backup, and not part of a machine restored from it."
			>
				{machine.isPending ? (
					<Skeleton lines={2} />
				) : disks.length === 0 ? (
					<p className="bk-p dim">The machine has no disks to back up.</p>
				) : (
					<div className="lst bk-sws">
						{disks.map((disk) => {
							const on = !c.excludeDisks.includes(disk.target);
							return (
								<div className="bk-ir" key={disk.target}>
									<span className="r-main">
										<b className="mono">{disk.target}</b>
										<i>
											{formatBytes(disk.capacityBytes)}
											{disk.pool ? ` · pool ${disk.pool}` : ""}
											{on ? "" : " · left out of backups"}
										</i>
									</span>
									<Switch
										aria-label={`Back up ${disk.target}`}
										checked={on}
										disabled={change.isPending}
										onChange={(event) =>
											toggleDisk(disk.target, event.target.checked)
										}
									/>
								</div>
							);
						})}
					</div>
				)}
			</Card>
			{hasFirmware ? (
				<Card
					title="UEFI and TPM state"
					subtitle="Seals the UEFI variables and the TPM secrets in the backup with neod's key."
				>
					<Switch
						label="Encrypt UEFI and TPM state"
						desc="Recommended: the TPM holds the machine's keys, for example for BitLocker."
						checked={c.encryptFirmware}
						disabled={change.isPending}
						onChange={(event) =>
							change.mutate({ ...c, encryptFirmware: event.target.checked })
						}
					/>
					<p className="bk-help">{FIRMWARE_WARNING}</p>
				</Card>
			) : null}
			<Card title="How the copy is made">
				<Banner kind="info" title="The machine keeps running">
					While it runs, the guest is not frozen: the backup is
					crash-consistent, like pulling the plug. Unsaved data in the guest's
					memory is missing from it, and the filesystem may need a check when a
					restored copy boots. Disks are copied one after the other: with more
					than one disk each is as of its own moment. Shut the machine down, or
					leave the other disks out, for one point in time.
				</Banner>
			</Card>
		</div>
	);
}
