import type { BackupItemView, ItemSchedule, Weekday } from "@neo/shared";
import { useState } from "react";
import { DONE, useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Field, Input, Switch } from "@/components/ui/fields";
import { FormFooter } from "@/components/ui/form-footer";
import { Kv } from "@/components/ui/kv";
import { Segmented } from "@/components/ui/segmented";
import { useToast } from "@/components/ui/toast";
import {
	DaysField,
	FIRMWARE_WARNING,
	NoBackupShare,
	RetentionFields,
	SHARE_NOTE,
	TargetFields,
	targetOf,
	useBackupShares,
	usesFolder,
	useVmDestination,
} from "@/features/backups/shared";
import { useMachineDetail } from "@/features/machines/detail/queries";
import { errorText } from "@/features/settings/format";
import { formatClock } from "@/lib/format";
import {
	useConfigChange,
	useItemActions,
	useItemConfig,
	usePoints,
	useStorage,
} from "../queries";
import { useRemoveServerItem, useServerRemoved } from "../servers/queries";
import { available as serverPageAvailable } from "../servers/ServerPage";
import { useZone, whenWords } from "../shell/format";
import { daysWords, keepWords } from "../shell/model";
import { serverHref } from "../shell/nav";

const DEFAULTS_WORD: Record<BackupItemView["kind"], string> = {
	neo: "neod",
	machine: "machines",
	stack: "stacks",
	"host-folders": "folder items",
	"server-folders": "folder items",
	"server-project": "compose projects",
	"server-container": "containers",
	icloud: "folders and servers",
};

/** The "Schedule" tab: on or off, the defaults or an own time, days and keep numbers, and what belongs to the kind. */
export function ScheduleTab({ item }: { item: BackupItemView }) {
	const go = useGo();
	const toast = useToast();
	const zone = useZone();
	const storage = useStorage();
	const destination = useVmDestination();
	const { setEnabled, setSchedule, setConfig } = useItemActions();
	const shares = useBackupShares();
	const config = useItemConfig(item.id);
	const own = item.schedule.mode === "own";
	const [wantOwn, setWantOwn] = useState<boolean>();
	const [at, setAt] = useState<string>();
	const [days, setDays] = useState<Weekday[]>();
	const [retention, setRetention] = useState<ItemSchedule["retention"]>();
	const [target, setTarget] = useState<{ mount: string; folder: string }>();
	const [error, setError] = useState<string>();
	const [deleting, setDeleting] = useState(false);
	const serverRemoved = useServerRemoved(item);
	// what is left to do with the backups of a removed server depends on what it has (the wording follows the points)
	const kept = usePoints(item.id, serverRemoved);
	const keptPoints = kept.data ?? [];
	const keptDumps = keptPoints.some((p) => (p.dumps?.length ?? 0) > 0);
	const removeItem = useRemoveServerItem();
	const showOwn = wantOwn ?? own;
	const current = {
		at: at ?? item.schedule.at,
		days: days ?? item.schedule.days,
		retention: retention ?? item.schedule.retention,
	};
	// A machine saves to a plain folder on a share only while no repository was set up: then this machine's own share and folder
	// are here (the defaults of Settings › Machines only start a machine that has none).
	const folderRoute = item.kind === "machine" && usesFolder(destination.data);
	const noShare = shares.data !== undefined && shares.data.length === 0;
	const savedTarget = {
		mount: item.target?.mount ?? "",
		folder: item.target?.folder ?? "neo-backups/vms",
	};
	const targetNow = target ?? savedTarget;
	const targetDirty =
		folderRoute &&
		!noShare &&
		(targetNow.mount !== savedTarget.mount ||
			targetNow.folder !== savedTarget.folder);
	const chosen = targetOf(targetNow);
	const gone =
		folderRoute && item.target && shares.data
			? !shares.data.some((s) => s.name === item.target?.mount)
			: false;
	const scheduleDirty =
		(current.at !== item.schedule.at ? 1 : 0) +
		(current.days.join() !== item.schedule.days.join() ? 1 : 0) +
		(JSON.stringify(current.retention) !==
		JSON.stringify(item.schedule.retention)
			? 1
			: 0) +
		(showOwn !== own ? 1 : 0);
	const dirtyCount = scheduleDirty + (targetDirty ? 1 : 0);
	const discard = () => {
		setWantOwn(undefined);
		setAt(undefined);
		setDays(undefined);
		setRetention(undefined);
		setTarget(undefined);
		setError(undefined);
	};
	const save = async () => {
		setError(undefined);
		try {
			if (targetDirty && chosen && config.data?.kind === "machine")
				await setConfig.mutateAsync({
					id: item.id,
					config: { ...config.data, target: chosen },
				});
			// the numbers are saved only when they were changed: saving the share alone must not turn a machine that follows the
			// defaults into one with a schedule of its own
			if (scheduleDirty > 0)
				await setSchedule.mutateAsync({
					id: item.id,
					schedule: showOwn ? { mode: "own", ...current } : null,
				});
			discard();
			toast("Backup schedule saved", { kind: "success" });
		} catch (cause) {
			setError(errorText(cause));
		}
	};
	const saveBlock = targetDirty
		? !chosen
			? "Choose a share and a folder below the share first."
			: config.data?.kind !== "machine"
				? "The settings of the machine are still loading."
				: undefined
		: undefined;
	const toggle = async (enabled: boolean) => {
		try {
			await setEnabled.mutateAsync({ id: item.id, enabled });
		} catch (cause) {
			toast.error(
				enabled ? "Could not turn backups on" : "Could not turn backups off",
				cause,
			);
		}
	};
	const nextWords = item.nextRunAt
		? whenWords(item.nextRunAt, Date.now(), zone)
		: null;
	return (
		<div className="bk-sch" data-testid="bk-schedule">
			{item.kind === "machine" ? (
				destination.data?.kind === "folder" ? (
					<Banner
						kind="warn"
						title="Backups go to a plain folder, not encrypted"
					>
						The backups of this machine are saved as plain folders on the share
						and folder below. They are encrypted once the backup repository is
						created in Storage. A machine that has none of its own starts with
						the share and folder chosen in Settings › Machines.
					</Banner>
				) : destination.data?.kind === "refused" ? (
					<Banner kind="error" title="Machine backups cannot run now">
						{destination.data.reason}
					</Banner>
				) : (
					<Banner kind="info" title="Backups go to the encrypted repository">
						Machine backups are saved encrypted in the backup repository
						{storage.data?.repository.share
							? ` on the share ${storage.data.repository.share}`
							: ""}{" "}
						(Storage). A machine has no share or folder of its own.
					</Banner>
				)
			) : null}
			{serverRemoved ? (
				<div data-testid="bk-server-gone">
					<Card title="Server removed">
						<div className="stack-16">
							<Banner kind="warn" title="This server was removed">
								Nothing can be backed up from it or sent back to it any more.
								{keptPoints.length > 0
									? ` Its backups are kept in the repository: look into them in the Browse tab and download what you need${keptDumps ? "; a database dump can still be restored as a file" : ""}. They cannot be restored to the server.`
									: " It has no backups."}{" "}
								Deleting the item forgets its backups (the repository gives the
								space back at its next weekly upkeep).
							</Banner>
							<div>
								<Button
									size="sm"
									variant="danger"
									icon="trash"
									data-testid="bk-delete-item"
									onClick={() => setDeleting(true)}
								>
									Delete this item…
								</Button>
							</div>
						</div>
						{deleting ? (
							<ConfirmDialog
								open
								onOpenChange={(open) => !open && setDeleting(false)}
								danger
								title={`Delete ${item.name}?`}
								confirmLabel="Delete item"
								confirmText={item.name}
								message="The item and its history are deleted, and all its backups are forgotten in the repository. This cannot be undone. Nothing on the server is changed."
								onConfirm={async () => {
									await removeItem.mutateAsync({
										id: item.id,
										confirm: item.name,
									});
									toast(`${item.name} was deleted`, { kind: "success" });
									go("/backups", DONE);
								}}
							/>
						) : null}
					</Card>
				</div>
			) : item.kind === "server-folders" ||
				item.kind === "server-project" ||
				item.kind === "server-container" ? (
				<Card
					title="Server"
					subtitle="Reached over SSH with neod's own key. No password is stored."
					actions={
						serverPageAvailable && !serverRemoved ? (
							<Button
								size="sm"
								icon="server"
								onClick={() =>
									go(serverHref(item.group.replace(/^server:/, "")))
								}
							>
								Details…
							</Button>
						) : undefined
					}
				/>
			) : null}
			{folderRoute ? (
				<Card title="Where it is saved" data-testid="bk-machine-target">
					<div className="stack-16">
						{noShare ? (
							<NoBackupShare />
						) : (
							<>
								{gone ? (
									<Banner
										kind="error"
										title={`The share ${item.target?.mount} is not available`}
									>
										Backups of {item.name} fail until you choose another share
										below and save, or the share is back in Disk.
									</Banner>
								) : null}
								<TargetFields
									idPrefix="bk-machine"
									shares={(shares.data ?? []).map((s) => ({ name: s.name }))}
									value={targetNow}
									onChange={setTarget}
									attempted
								/>
								<p className="bk-help">{SHARE_NOTE}</p>
							</>
						)}
					</div>
				</Card>
			) : null}
			<Card title="Schedule">
				<div className="stack-16">
					<Switch
						label="Back up on a schedule"
						desc={
							item.enabled
								? nextWords
									? `Next backup ${nextWords}`
									: "On"
								: "Off: backups happen only when you start them."
						}
						checked={item.enabled}
						disabled={setEnabled.isPending}
						onChange={(event) => void toggle(event.target.checked)}
					/>
					{item.kind === "icloud" ? (
						<p className="bk-help">
							Each run copies what is new or changed into the archive; nothing
							is deleted from it, so there is no retention to set.
						</p>
					) : null}
					<div className="bk-pick">
						<Segmented
							label="Schedule source"
							value={showOwn ? "own" : "defaults"}
							onValueChange={(v) => setWantOwn(v === "own")}
							options={[
								{ value: "defaults", label: "Defaults" },
								{ value: "own", label: "Own schedule" },
							]}
						/>
					</div>
					{showOwn ? (
						<div className="bk-form">
							<Field
								label="Time"
								htmlFor="bk-at"
								help="In the host's time zone."
							>
								<Input
									id="bk-at"
									type="time"
									value={current.at}
									onChange={(event) => setAt(event.target.value)}
								/>
							</Field>
							<DaysField days={current.days} onChange={setDays} />
							{item.kind === "icloud" ? null : (
								<div>
									<div className="label">Keep</div>
									<RetentionFields
										idPrefix="bk-keep"
										value={current.retention}
										onChange={setRetention}
									/>
								</div>
							)}
							{error ? (
								<Banner kind="error" title="The schedule was not saved">
									{error}
								</Banner>
							) : null}
						</div>
					) : (
						<div className="bk-defs">
							<Kv
								compact
								items={[
									{ k: "Time", value: formatClock(item.schedule.at) },
									{ k: "Days", value: daysWords(item.schedule.days) },
									...(item.kind === "icloud"
										? []
										: [
												{
													k: "Keep",
													value: keepWords(item.schedule.retention).replace(
														"keeps ",
														"",
													),
												},
											]),
								]}
							/>
							<p className="bk-help">
								Every one of your {DEFAULTS_WORD[item.kind]} without a schedule
								of its own uses these.
							</p>
							<div className="bk-save">
								<Button icon="settings" onClick={() => go("/backups/settings")}>
									Change the defaults
								</Button>
							</div>
							{wantOwn === false && own ? (
								<Banner kind="info" title="Back to the defaults">
									Save to give up the own schedule of {item.name}.
								</Banner>
							) : null}
							{error ? (
								<Banner kind="error" title="The schedule was not saved">
									{error}
								</Banner>
							) : null}
						</div>
					)}
					<FormFooter
						dirtyCount={dirtyCount}
						saving={setSchedule.isPending || setConfig.isPending}
						{...(saveBlock ? { disabledReason: saveBlock } : {})}
						onSave={() => void save()}
						onDiscard={discard}
					/>
				</div>
			</Card>
			{item.kind === "machine" ? <MachineFirmware item={item} /> : null}
		</div>
	);
}

/** The UEFI and TPM switch of a machine, next to its schedule (a machine that has neither does not show it). */
function MachineFirmware({ item }: { item: BackupItemView }) {
	const config = useItemConfig(item.id);
	const machine = useMachineDetail(item.name);
	const change = useConfigChange(item.id);
	if (config.data?.kind !== "machine") return null;
	const c = config.data;
	const has = machine.data
		? machine.data.tpm || machine.data.firmware !== "bios"
		: true;
	if (!has) return null;
	return (
		<Card title="UEFI and TPM state">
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
	);
}
