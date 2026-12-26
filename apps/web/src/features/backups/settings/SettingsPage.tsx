import type { BackupItemView, GroupSchedule } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/empty";
import { Switch } from "@/components/ui/fields";
import { ListRow } from "@/components/ui/table";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import {
	defaultsKey,
	FIRMWARE_WARNING,
	NO_SHARE_REASON,
	NoBackupShare,
	TargetFields,
	targetOf,
	useBackupShares,
	useVmDestination,
} from "@/features/backups/shared";
import { errorText } from "@/features/settings/format";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import {
	defaultsAllKey,
	refreshBackups,
	useDefaultsAll,
	useItemActions,
	useItems,
	useSummary,
} from "../queries";
import { BackupsFrame } from "../shell/BackupsFrame";
import { itemHref } from "../shell/nav";
import { KindTile, LoadError, StateBadge } from "../shell/parts";
import { AddFoldersDialog } from "./AddFoldersDialog";
import { ICloudCard } from "./ICloudCard";
import { NotificationsCard } from "./NotificationsCard";
import {
	type DefaultsValues,
	ScheduleDefaultsCard,
} from "./ScheduleDefaultsCard";
import { ServersCard } from "./ServersCard";
import { TakeoutCard } from "./TakeoutCard";

/** The machines' defaults live with the machine engine (`backups.defaults`): the time, days, keep and the firmware switch. */
function MachinesCard() {
	const queryClient = useQueryClient();
	const retry = useRetryAfterConfirm();
	const saved = useQuery({
		queryKey: defaultsKey,
		queryFn: () => trpcClient.backups.defaults.get.query(),
	});
	const [encrypt, setEncrypt] = useState<boolean>();
	const [folder, setFolder] = useState<{ mount: string; folder: string }>();
	const destination = useVmDestination();
	const shares = useBackupShares();
	if (saved.isLoadingError)
		return (
			<LoadError
				title="Could not load the backup defaults"
				error={saved.error}
				onRetry={() => void saved.refetch()}
			/>
		);
	if (!saved.data)
		return (
			<Card>
				<Skeleton lines={4} />
			</Card>
		);
	const d = saved.data;
	const encryptNow = encrypt ?? d.encryptFirmware;
	// Machine backups go to a plain folder on a share only while no repository was ever set up (the repository is encrypted and has
	// its own place, Storage): then the share and the folder are chosen here.
	const folderRoute = destination.data?.kind === "folder";
	const noShare = shares.data !== undefined && shares.data.length === 0;
	const savedFolder = d.target
		? { mount: String(d.target.mount), folder: d.target.folder }
		: { mount: shares.data?.[0]?.name ?? "", folder: "neo-backups/vms" };
	const folderNow = folder ?? savedFolder;
	const folderDirty =
		folderRoute &&
		(folderNow.mount !== savedFolder.mount ||
			folderNow.folder !== savedFolder.folder);
	const chosen = targetOf(folderNow);
	return (
		<ScheduleDefaultsCard
			id="machines"
			title="Machines"
			subtitle="Machines use these until you give one its own schedule on its Schedule tab."
			value={{ at: d.at, days: d.days, retention: d.retention }}
			{...(folderRoute && (noShare || !chosen)
				? {
						disabledReason: noShare
							? NO_SHARE_REASON
							: "Choose a share and a folder below the share first.",
					}
				: {})}
			extra={
				<div className="stack-8">
					{folderRoute ? (
						<div className="stack-8" data-testid="bk-vm-folder">
							<Banner kind="warn" title="Machine backups are not encrypted">
								No backup repository is set up, so machine backups are saved as
								plain folders on the share and folder below. Create the
								repository in Storage to save them encrypted instead.
							</Banner>
							{noShare ? (
								<NoBackupShare />
							) : (
								<>
									<TargetFields
										idPrefix="bk-vm"
										shares={(shares.data ?? []).map((s) => ({ name: s.name }))}
										value={folderNow}
										onChange={setFolder}
										attempted
									/>
									<p className="bk-help">
										Machines that have no share of their own start with this
										one. A machine that has its own keeps it: change it on that
										machine's Schedule tab.
									</p>
								</>
							)}
						</div>
					) : null}
					<Switch
						label="Encrypt UEFI and TPM state"
						desc="Seals the machines' UEFI variables and TPM secrets in the backup with neod's key."
						checked={encryptNow}
						onChange={(event) => setEncrypt(event.target.checked)}
					/>
					{!encryptNow ? <p className="bk-help">{FIRMWARE_WARNING}</p> : null}
				</div>
			}
			extraDirty={
				(encryptNow !== d.encryptFirmware ? 1 : 0) + (folderDirty ? 1 : 0)
			}
			onDiscardExtra={() => {
				setEncrypt(undefined);
				setFolder(undefined);
			}}
			saveToast="Backup defaults saved"
			onSave={async (values: DefaultsValues) => {
				await retry(() =>
					trpcClient.backups.defaults.set.mutate({
						at: values.at,
						days: values.days,
						target: folderRoute && chosen ? chosen : d.target,
						encryptFirmware: encryptNow,
						retention: values.retention,
					}),
				);
				await queryClient.invalidateQueries({ queryKey: defaultsKey });
				await refreshBackups(queryClient);
			}}
		/>
	);
}

/** Saves the numbers of one of the item layer's groups of defaults. */
function useGroupSave(group: "stacks" | "neo" | "folders-servers") {
	const queryClient = useQueryClient();
	const retry = useRetryAfterConfirm();
	return async (schedule: GroupSchedule) => {
		await retry(() =>
			trpcClient.backups.items.defaults.set.mutate({ group, schedule }),
		);
		await queryClient.invalidateQueries({ queryKey: defaultsAllKey });
		await refreshBackups(queryClient);
	};
}

function StacksCard({ all }: { all: { stacks: GroupSchedule } }) {
	const queryClient = useQueryClient();
	const retry = useRetryAfterConfirm();
	const features = useFeatures();
	const summary = useSummary();
	const save = useGroupSave("stacks");
	const manageable = Boolean(features?.includes("docker.backups"));
	const repoReady = summary.data?.repository.state === "ready";
	const settings = useQuery({
		queryKey: ["backups", "docker", "settings"],
		enabled: manageable,
		queryFn: () => trpcClient.backups.docker.get.query(),
	});
	const on = Boolean(settings.data?.enabled && settings.data.schedule.enabled);
	return (
		<ScheduleDefaultsCard
			id="stacks"
			title="Docker stacks"
			subtitle="Nightly by default, one backup at a time, after the machines are done."
			value={all.stacks}
			toggle={{
				label: "Back up stacks on a schedule",
				desc: repoReady
					? "Runs the stacks one after another at the time below."
					: "Create the repository in Storage first.",
				checked: on,
				...(!manageable
					? { disabledReason: "The Docker backups are off on this host." }
					: !repoReady
						? { disabledReason: "Create the repository in Storage first." }
						: {}),
			}}
			saveToast="Docker backup settings saved"
			onSave={async (values) => {
				await save({
					at: values.at,
					days: values.days,
					retention: values.retention,
				});
				if (manageable && repoReady && values.on !== on)
					await retry(() =>
						trpcClient.backups.docker.update.mutate({
							enabled: values.on,
							schedule: { enabled: values.on },
						}),
					);
				await queryClient.invalidateQueries({
					queryKey: ["backups", "docker", "settings"],
				});
			}}
		/>
	);
}

function NeoCard({
	all,
	item,
}: {
	all: { neo: GroupSchedule };
	item: BackupItemView | undefined;
}) {
	const save = useGroupSave("neo");
	const { setEnabled } = useItemActions();
	return (
		<ScheduleDefaultsCard
			id="neo"
			title="neod itself"
			subtitle="The database (copied online), settings, stack files and notes files. Always encrypted, to the same repository."
			value={all.neo}
			{...(item
				? {
						toggle: {
							label: "Back up neod on a schedule",
							desc: "Recommended: neod is the one thing a restore cannot start without.",
							checked: item.enabled,
						},
					}
				: {})}
			saveToast="neod backup schedule saved"
			onSave={async (values) => {
				await save({
					at: values.at,
					days: values.days,
					retention: values.retention,
				});
				if (item && values.on !== item.enabled)
					await setEnabled.mutateAsync({ id: item.id, enabled: values.on });
			}}
		/>
	);
}

function FoldersCard({
	all,
	folders,
}: {
	all: { "folders-servers": GroupSchedule };
	folders: readonly BackupItemView[];
}) {
	const go = useGo();
	const save = useGroupSave("folders-servers");
	const [adding, setAdding] = useState(false);
	return (
		<>
			<ScheduleDefaultsCard
				id="folders"
				title="Folders and other servers"
				subtitle="Folders of this host and of other servers use these until you give one its own schedule on its Schedule tab."
				value={all["folders-servers"]}
				saveToast="Folder backup defaults saved"
				onSave={async (values) =>
					save({
						at: values.at,
						days: values.days,
						retention: values.retention,
					})
				}
			/>
			<section aria-label="Folders">
				<Card
					title="This host › Folders"
					subtitle="Folders of this host, backed up as their own items."
					actions={
						<Button size="sm" icon="plus" onClick={() => setAdding(true)}>
							Add folders…
						</Button>
					}
					flush
				>
					{folders.length === 0 ? (
						<p className="bk-p dim bk-pad">
							No folders of this host are backed up. Add a folder such as /etc
							or a home folder.
						</p>
					) : (
						folders.map((item) => (
							<ListRow
								key={item.id}
								lead={<KindTile kind={item.kind} />}
								title={item.name}
								sub="Folders of this host"
								trail={<StateBadge state={item.state} />}
								href={itemHref(item.id, "included")}
								onNavigate={go}
							/>
						))
					)}
				</Card>
			</section>
			{adding ? <AddFoldersDialog onClose={() => setAdding(false)} /> : null}
		</>
	);
}

function StackChoices({ stacks }: { stacks: readonly BackupItemView[] }) {
	const go = useGo();
	return (
		<section aria-label="Stacks">
			<Card
				title="Stacks"
				subtitle="Which volumes and folders each stack backs up. Open a stack to change it."
				flush
			>
				{stacks.length === 0 ? (
					<p className="bk-p dim bk-pad">There are no stacks yet.</p>
				) : (
					stacks.map((item) => (
						<ListRow
							key={item.id}
							lead={<KindTile kind={item.kind} />}
							title={item.name}
							sub="Opens What is included"
							trail={<StateBadge state={item.state} />}
							href={itemHref(item.id, "included")}
							onNavigate={go}
						/>
					))
				)}
			</Card>
		</section>
	);
}

/** `/backups/settings`: the defaults of each group, then the choices of each stack and the parts of other milestones. */
export function SettingsPage() {
	const all = useDefaultsAll();
	const items = useItems();
	const summary = useSummary();
	const none =
		summary.data?.repository.state === "missing" ||
		summary.data?.repository.state === "no-share";
	let body: React.ReactNode;
	if (all.isLoadingError || items.isLoadingError) {
		body = (
			<LoadError
				title="Could not load the backup defaults"
				error={all.error ?? items.error}
				onRetry={() => {
					void all.refetch();
					void items.refetch();
				}}
			/>
		);
	} else if (!all.data || !items.data) {
		body = <Skeleton kind="rows" lines={4} />;
	} else {
		const list = items.data;
		body = (
			<div className="bk-set" data-testid="bk-settings">
				{none ? (
					<Banner kind="info" title="No repository yet">
						These defaults apply once the repository exists (Storage).
					</Banner>
				) : null}
				<MachinesCard />
				<StacksCard all={all.data} />
				<NeoCard all={all.data} item={list.find((i) => i.kind === "neo")} />
				<FoldersCard
					all={all.data}
					folders={list.filter((i) => i.kind === "host-folders")}
				/>
				<ICloudCard />
				<TakeoutCard />
				<ServersCard />
				<NotificationsCard />
				<StackChoices stacks={list.filter((i) => i.kind === "stack")} />
			</div>
		);
	}
	void errorText;
	return <BackupsFrame current="settings">{body}</BackupsFrame>;
}
