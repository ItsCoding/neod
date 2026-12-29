import {
	type BootDevice,
	type Cdrom,
	type Disk,
	type HardwareField,
	type HardwarePatch,
	type HardwareResult,
	isSeedName,
	type Keymap,
	type MachineDetail,
	networkName,
	type VideoModel,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Field, Select, Slider, Switch } from "@/components/ui/fields";
import { FormFooter } from "@/components/ui/form-footer";
import { Progress } from "@/components/ui/progress";
import { useToast } from "@/components/ui/toast";
import { AddDiskDialog } from "@/features/machines/detail/AddDiskDialog";
import { CdromDialog } from "@/features/machines/detail/CdromDialog";
import { ExpandDiskDialog } from "@/features/machines/detail/ExpandDiskDialog";
import { useDetailActions } from "@/features/machines/detail/MachineDetailPage";
import {
	MoveDiskDialog,
	useDiskMoves,
} from "@/features/machines/detail/MoveDiskDialog";
import { detailKey, messageOf } from "@/features/machines/detail/queries";
import { formatBytes, formatMemorySlider } from "@/features/machines/format";
import { usePowerControl } from "@/features/machines/PowerButtons";
import {
	movable,
	placeOfDisk,
	placeText,
	usePlaces,
} from "@/features/machines/places";
import { refreshCapacity } from "@/features/machines/queries";
import { trpcClient } from "@/lib/trpc";

const GIB_MIB = 1024;
const KEYMAPS: Keymap[] = ["en-us", "en-gb", "de", "de-ch", "fr", "es", "it"];
const KEYMAP_LABEL: Record<Keymap, string> = {
	"en-us": "English (US)",
	"en-gb": "English (UK)",
	de: "German",
	"de-ch": "German (Swiss)",
	fr: "French",
	es: "Spanish",
	it: "Italian",
};
const BOOT_LABEL: Record<BootDevice, string> = {
	cdrom: "CD / DVD",
	disk: "Hard disk",
	network: "Network",
};

/** What is changed in the form and not saved yet (a field that is absent shows what is saved). */
type Draft = {
	vcpus?: number;
	gb?: number;
	maxGb?: number;
	bootOrder?: BootDevice[];
	keymap?: Keymap;
	video?: VideoModel;
};

/** The one patch of the form: only the fields that differ from the saved machine. */
function patchOf(m: MachineDetail, draft: Draft): HardwarePatch {
	const memory =
		draft.gb !== undefined && draft.gb * GIB_MIB !== m.memoryMiB
			? Math.round(draft.gb * 4) * 256
			: undefined;
	const maxMemory =
		draft.maxGb !== undefined && draft.maxGb * GIB_MIB !== m.maxMemoryMiB
			? Math.round(draft.maxGb * 4) * 256
			: undefined;
	return {
		...(draft.vcpus !== undefined && draft.vcpus !== m.vcpus
			? { vcpus: draft.vcpus }
			: {}),
		...(memory !== undefined ? { memoryMiB: memory } : {}),
		...(maxMemory !== undefined ? { maxMemoryMiB: maxMemory } : {}),
		...(draft.bootOrder && draft.bootOrder.join(",") !== m.bootOrder.join(",")
			? { bootOrder: draft.bootOrder }
			: {}),
		...(draft.keymap !== undefined && draft.keymap !== m.keymap
			? { keymap: draft.keymap }
			: {}),
		...(draft.video !== undefined && draft.video !== m.video
			? { video: draft.video }
			: {}),
	};
}
const FIELD_LABEL: Record<HardwareField, string> = {
	vcpus: "vCPUs",
	maxMemory: "Maximum memory",
	bootOrder: "Boot order",
	network: "Network",
	keymap: "Keyboard",
	video: "Display",
	secureBoot: "Secure Boot",
	clipboard: "Clipboard",
};

type Queries = ReturnType<typeof useQueryClient>;

/** Sends one hardware change (`machines.hardware.update`) and refreshes the detail. */
async function applyHardware(
	queryClient: Queries,
	name: string,
	patch: HardwarePatch,
): Promise<HardwareResult> {
	const result = await trpcClient.machines.hardware.update.mutate({
		name,
		patch,
		opId: crypto.randomUUID(),
	});
	void refreshCapacity(queryClient);
	await queryClient.invalidateQueries({ queryKey: detailKey(name) });
	return result;
}

/** One card of the tab: title, the apply line and its own error. Each card saves on its own. */
function HwCard({
	title,
	icon,
	children,
}: {
	title: string;
	icon: IconName;
	children: ReactNode;
}) {
	return (
		<Card
			title={
				<span className="row g8">
					<Icon name={icon} size="sm" />
					{title}
				</span>
			}
		>
			<div className="stack-16">{children}</div>
		</Card>
	);
}

/** The card's apply button and its error; the change is only sent on press. */
function useApply(name: string) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	/** `inDialog`: a confirm dialog is waiting for this, so a failure is thrown to it (it shows the reason and stays open) instead of shown in the card. */
	async function apply(
		patch: HardwarePatch,
		saved = "Saved",
		{ inDialog = false }: { inDialog?: boolean } = {},
	) {
		setBusy(true);
		setError(null);
		try {
			const result = await applyHardware(queryClient, name, patch);
			toast(
				result.pendingRestart.length
					? `${saved}. Restart to apply.`
					: `${saved}.`,
				{ kind: "success" },
			);
			return true;
		} catch (failure) {
			if (inDialog) throw failure;
			setError(messageOf(failure));
			return false;
		} finally {
			setBusy(false);
		}
	}

	return { apply, busy, error, setError };
}

/** Restart-pending banner: what waits for a restart, and a restart now. */
export function PendingRestartBanner({ m }: { m: MachineDetail }) {
	const { request, dialog } = usePowerControl();
	if (
		m.pendingRestart.length === 0 ||
		(m.state !== "running" && m.state !== "paused")
	) {
		return null;
	}
	const fields = [...new Set(m.pendingRestart.map((f) => FIELD_LABEL[f]))];
	return (
		<>
			<Banner
				kind="warn"
				title="Restart pending"
				action={
					<Button size="sm" icon="restart" onClick={() => request(m, "reboot")}>
						Restart now
					</Button>
				}
			>
				{fields.join(", ")} will take effect after the machine restarts.
			</Banner>
			{dialog}
		</>
	);
}

function CpuCard({
	m,
	vcpus,
	onChange,
}: {
	m: MachineDetail;
	vcpus: number;
	onChange: (draft: Draft) => void;
}) {
	return (
		<HwCard title="CPU" icon="cpu">
			<Field
				label="Virtual CPUs"
				help={
					m.state === "stopped"
						? "Applies now."
						: "Changes apply after restart."
				}
			>
				<Slider
					label="Virtual CPUs"
					min={1}
					max={16}
					step={1}
					value={vcpus}
					unit="vCPU"
					onValueChange={(value) => onChange({ vcpus: value })}
				/>
			</Field>
		</HwCard>
	);
}

/** What becomes of memory the guest frees, and from when on; nothing for a box that does not tell. */
function freedMemoryText(m: MachineDetail): string | null {
	if (!m.freedMemory) return null;
	const { now, next, resumes, why } = m.freedMemory;
	// The setting only offers it to the guest. The Windows driver does not take it (virtio-win, December 2026).
	if (m.os.family === "windows")
		return `Windows keeps the memory it frees while the machine runs, because its driver does not report it${now || next ? "; neod's setting for it does no harm" : ""}.`;
	// A machine that is off starts with its saved definition, unless its memory was saved: then it goes on with what it had.
	const off = m.state === "stopped";
	const has = off && !resumes ? next : now;
	if (!has && !next)
		return `Memory this machine frees stays with the machine while it runs${why ? `: ${why}` : ""}.`;
	let when = off
		? " after it was started, turned off and started again"
		: " after the machine was off and on again";
	if (has) {
		when = off ? " from its next start on" : "";
		if (!next)
			when += off
				? " until it is turned off"
				: " until the machine is turned off";
	}
	return `Memory this machine frees goes back to the host${when}, if its system reports it (Linux 5.7 or newer does).`;
}

function MemoryCard({
	m,
	gb,
	maxGb,
	onChange,
}: {
	m: MachineDetail;
	gb: number;
	maxGb: number;
	onChange: (draft: Draft) => void;
}) {
	const running = m.state === "running" || m.state === "paused";
	const aboveMax = running && gb * GIB_MIB > m.maxMemoryMiB;
	const freed = freedMemoryText(m);
	return (
		<HwCard title="Memory" icon="memory">
			<Field
				label="Memory"
				help={running ? "Live up to the maximum (balloon)." : "Applies now."}
			>
				<Slider
					label="Memory in gigabytes"
					min={1}
					max={32}
					step={0.25}
					format={formatMemorySlider}
					value={gb}
					onValueChange={(value) => onChange({ gb: value })}
				/>
			</Field>
			{aboveMax ? (
				<p className="err">
					Above the maximum: {formatMemorySlider(m.maxMemoryMiB / GIB_MIB)} is
					the limit now. Raise the maximum, which needs a restart, and the
					machine takes this much after it restarts.
				</p>
			) : null}
			<Field label="Maximum" help="The maximum takes a restart.">
				<Slider
					label="Maximum memory in gigabytes"
					min={1}
					max={32}
					step={0.25}
					format={formatMemorySlider}
					value={maxGb}
					onValueChange={(value) => onChange({ maxGb: value })}
				/>
			</Field>
			{freed ? <p className="help">{freed}</p> : null}
		</HwCard>
	);
}

function DisksCard({ m }: { m: MachineDetail }) {
	const [expanding, setExpanding] = useState<Disk | null>(null);
	const [adding, setAdding] = useState(false);
	const [moving, setMoving] = useState<Disk | null>(null);
	// the other box has one place for the disks of its machines, so nothing is asked or moved there
	const here = m.box === "local";
	const places = usePlaces(here).data;
	const moves = useDiskMoves(here).data;
	const moveOf = (disk: Disk) =>
		moves?.find((j) => j.target === `${m.name} ${disk.target}`);
	return (
		<HwCard title="Disks" icon="hard-drive">
			<ul className="list">
				{m.disks.map((disk) => {
					const pct =
						disk.capacityBytes > 0
							? Math.round((disk.allocationBytes / disk.capacityBytes) * 100)
							: 0;
					const place = placeOfDisk(disk);
					const foreign = here && place === null && !disk.readonly;
					const move = moveOf(disk);
					const elsewhere = places?.some((p) => p.place !== place) === true;
					return (
						<li key={disk.target} className="mch-disk">
							<div className="mch-disk-top">
								<span className="grow min0">
									<b className="mono">{disk.target}</b>{" "}
									<span className="dim">
										{disk.bus} · {disk.format}
									</span>
									<br />
									{here && place ? (
										<>
											<span className="dim">
												Lies on {placeText(place, places)}
											</span>
											<br />
										</>
									) : null}
									<span className="mono dim mch-path">{disk.path}</span>
								</span>
								<span className="mch-disk-act">
									<b className="mono">{formatBytes(disk.capacityBytes)}</b>
									<Button
										size="sm"
										disabled={disk.readonly}
										aria-label={`Expand disk ${disk.target}`}
										onClick={() => setExpanding(disk)}
									>
										Expand
									</Button>
									{here && movable(disk) && (elsewhere || move) ? (
										<Button
											size="sm"
											aria-label={`Move disk ${disk.target}`}
											onClick={() => setMoving(disk)}
										>
											Move disk
										</Button>
									) : null}
								</span>
							</div>
							{disk.readonly ? null : (
								<div className="mch-disk-use">
									<Progress
										thin
										value={disk.allocationBytes}
										max={Math.max(1, disk.capacityBytes)}
										ariaLabel={`Disk ${disk.target} written`}
									/>
									<span className="mono t12">
										<b>{formatBytes(disk.allocationBytes)}</b> of{" "}
										{formatBytes(disk.capacityBytes)}
										<em>{pct}%</em>
									</span>
								</div>
							)}
							{foreign ? (
								<p className="help mt8">
									This disk lies outside the folders neod manages, so it is not
									backed up.{" "}
									{movable(disk)
										? "Move disk brings it in."
										: "It is not a disk file neod can move."}
								</p>
							) : null}
							{move ? (
								<div className="mt8">
									<Progress
										value={move.progress ?? 0}
										max={100}
										indeterminate={move.progress == null}
										label="Moving this disk"
										right={move.message}
									/>
								</div>
							) : null}
						</li>
					);
				})}
			</ul>
			<div>
				<Button size="sm" icon="plus" onClick={() => setAdding(true)}>
					Add disk
				</Button>
			</div>
			{expanding ? (
				<ExpandDiskDialog
					machine={m}
					disk={expanding}
					onClose={() => setExpanding(null)}
				/>
			) : null}
			{adding ? (
				<AddDiskDialog
					machine={m}
					places={places}
					onClose={() => setAdding(false)}
				/>
			) : null}
			{moving && places ? (
				<MoveDiskDialog
					machine={m}
					disk={moving}
					places={places}
					running={moveOf(moving)?.id}
					onClose={() => setMoving(null)}
				/>
			) : null}
		</HwCard>
	);
}

/** A drive with the CD neod made for the first start; it is neod's to change. */
const holdsNeodCd = (cd: Cdrom): boolean =>
	cd.image !== null && isSeedName(cd.image.volume);

function CdCard({ m }: { m: MachineDetail }) {
	const [changing, setChanging] = useState<Cdrom | null>(null);
	return (
		<HwCard title="CD / DVD" icon="cd">
			{m.cdroms.length === 0 ? <p className="dim">No drive.</p> : null}
			{m.cdroms.map((cd) =>
				holdsNeodCd(cd) ? (
					<div key={cd.target}>
						<b className="mono">{cd.target}</b>{" "}
						<span className="dim">CD of neod for the first start</span>
						<p className="help">
							Leave it in: without it some systems take themselves for new ones
							and make new SSH keys.
						</p>
					</div>
				) : (
					<div key={cd.target} className="row between">
						<span>
							<b className="mono">{cd.target}</b>{" "}
							<span className="dim">
								{cd.image ? cd.image.volume : "Empty"}
							</span>
						</span>
						<Button size="sm" onClick={() => setChanging(cd)}>
							Change
						</Button>
					</div>
				),
			)}
			{changing ? (
				<CdromDialog
					machine={m}
					cdrom={changing}
					onClose={() => setChanging(null)}
				/>
			) : null}
		</HwCard>
	);
}

function BootCard({
	m,
	order,
	onChange,
}: {
	m: MachineDetail;
	order: BootDevice[];
	onChange: (draft: Draft) => void;
}) {
	const move = (index: number, by: number) => {
		const next = [...order];
		const target = index + by;
		if (target < 0 || target >= next.length) return;
		[next[index], next[target]] = [
			next[target] as BootDevice,
			next[index] as BootDevice,
		];
		onChange({ bootOrder: next });
	};
	// A disc that is still in the drive and still first keeps starting the installer.
	const discFirst =
		order[0] === "cdrom" &&
		m.cdroms.some((cd) => cd.image !== null && !holdsNeodCd(cd));
	return (
		<HwCard title="Boot order" icon="arrows-up-down">
			{discFirst ? (
				<p className="dim">
					Eject the installer disc (CD / DVD, Change) once the installation is
					done, or move Hard disk to the top.
				</p>
			) : null}
			<ol className="list">
				{order.map((device, i) => (
					<li key={device} className="row between">
						<span>
							{i + 1}. <b>{BOOT_LABEL[device]}</b>
						</span>
						<span className="row g8">
							<Button
								size="sm"
								variant="ghost"
								iconOnly
								icon="arrow-up"
								aria-label={`Move ${BOOT_LABEL[device]} up`}
								disabled={i === 0}
								onClick={() => move(i, -1)}
							/>
							<Button
								size="sm"
								variant="ghost"
								iconOnly
								icon="arrow-down"
								aria-label={`Move ${BOOT_LABEL[device]} down`}
								disabled={i === order.length - 1}
								onClick={() => move(i, 1)}
							/>
						</span>
					</li>
				))}
			</ol>
		</HwCard>
	);
}

/** Firmware: shown always; the Secure Boot switch only for a stopped x86_64 machine (the firmware resets on the change). */
function FirmwareCard({ m }: { m: MachineDetail }) {
	const { apply, busy, error } = useApply(m.name);
	const [confirming, setConfirming] = useState<boolean | null>(null);
	const secureBootOn = m.firmware === "uefi-secure";
	const firmwareLabel =
		m.firmware === "bios"
			? "BIOS"
			: m.firmware === "uefi"
				? "UEFI"
				: "UEFI with Secure Boot";
	const canSwitch =
		m.state === "stopped" && m.arch === "x86_64" && m.firmware !== "bios";
	return (
		<HwCard title="Firmware" icon="shield">
			{error ? <Banner kind="error">{error}</Banner> : null}
			<p>
				<b>{firmwareLabel}</b> · TPM {m.tpm ? "2.0 (emulated)" : "none"}
			</p>
			{canSwitch ? (
				<Switch
					label="Secure boot"
					desc="Only signed bootloaders start. Changing it resets the boot entries."
					checked={secureBootOn}
					disabled={busy}
					onChange={(event) => setConfirming(event.target.checked)}
				/>
			) : null}
			{confirming !== null ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => {
						if (!open) setConfirming(null);
					}}
					title={confirming ? "Turn on Secure Boot?" : "Turn off Secure Boot?"}
					message="The boot entries are reset. The machine boots the installed system through the firmware again, so check that it starts."
					confirmLabel={
						confirming ? "Turn on Secure Boot" : "Turn off Secure Boot"
					}
					onConfirm={async () => {
						// the dialog shows its loading state until the change is done; a failure stays in the dialog, which stays open
						await apply(
							{ secureBoot: { enabled: confirming, resetNvram: true } },
							"Secure Boot changed",
							{ inDialog: true },
						);
						setConfirming(null);
					}}
				/>
			) : null}
		</HwCard>
	);
}

function NetworkCard({ m }: { m: MachineDetail }) {
	return (
		<HwCard title="Network" icon="network">
			{m.nics.length === 0 ? (
				<p className="dim">No network interface.</p>
			) : null}
			{m.nics.map((nic) => (
				<div key={nic.mac} className="row between">
					<span>{networkName(nic.source)}</span>
					<span className="mono dim">{nic.mac}</span>
				</div>
			))}
			<p>
				IP: <span className="mono">{m.ip ?? "none"}</span>
				{m.ip && m.ipSource ? (
					<span className="dim">
						{" "}
						· from the {m.ipSource === "agent" ? "guest agent" : m.ipSource}
					</span>
				) : null}
			</p>
		</HwCard>
	);
}

function DisplayCard({
	keymap,
	video,
	onChange,
}: {
	keymap: Keymap;
	video: VideoModel;
	onChange: (draft: Draft) => void;
}) {
	return (
		<HwCard title="Display" icon="monitor">
			<Field label="Keyboard layout" htmlFor="hw-keymap">
				<Select
					id="hw-keymap"
					value={keymap}
					onChange={(e) => onChange({ keymap: e.target.value as Keymap })}
					options={KEYMAPS.map((value) => ({
						value,
						label: KEYMAP_LABEL[value],
					}))}
				/>
			</Field>
			<Field label="Video" htmlFor="hw-video">
				<Select
					id="hw-video"
					value={video}
					onChange={(e) => onChange({ video: e.target.value as VideoModel })}
					options={[
						{ value: "virtio", label: "VirtIO (recommended)" },
						{ value: "vga", label: "VGA (older systems)" },
					]}
				/>
			</Field>
		</HwCard>
	);
}

/** The `qemu-vdagent` channel: one switch, applied at once (a running machine takes it at the next restart). */
function ClipboardCard({ m }: { m: MachineDetail }) {
	const { apply, busy, error } = useApply(m.name);
	return (
		<HwCard title="Clipboard" icon="clipboard">
			{error ? <Banner kind="error">{error}</Banner> : null}
			<Switch
				label="Share clipboard with the console"
				desc="Needed for copy and paste in the console. While it is on, snapshots of the running machine cannot include its memory."
				checked={m.clipboard}
				disabled={busy}
				onChange={(event) =>
					void apply({ clipboard: event.target.checked }, "Clipboard saved")
				}
			/>
			{m.pendingRestart.includes("clipboard") ? (
				<p className="dim">Restart to apply.</p>
			) : null}
		</HwCard>
	);
}

function StartupCard({ m }: { m: MachineDetail }) {
	const { apply, busy, error } = useApply(m.name);
	return (
		<HwCard title="Startup" icon="zap">
			{error ? <Banner kind="error">{error}</Banner> : null}
			<Switch
				label="Start with the host"
				desc="Starts the machine when the host boots."
				checked={m.autostart}
				disabled={busy}
				onChange={(event) =>
					void apply({ autostart: event.target.checked }, "Startup saved")
				}
			/>
		</HwCard>
	);
}

function DangerCard() {
	const { openDialog } = useDetailActions();
	return (
		<HwCard title="Danger zone" icon="trash">
			<div className="row between">
				<span>
					Delete this machine. Its disks stay unless you choose to delete them
					too.
				</span>
				<Button variant="danger" onClick={() => openDialog("delete")}>
					Delete machine
				</Button>
			</div>
		</HwCard>
	);
}

/**
 * The Hardware tab (design rule 9): the numbers, the boot order and the display are one form with one Save at the bottom
 * (it sticks to the page while something is unsaved); the switches, the disks and the disc save at once.
 */
export function HardwareTab({ m }: { m: MachineDetail }) {
	const [draft, setDraft] = useState<Draft>({});
	const { apply, busy, error, setError } = useApply(m.name);
	const patch = patchOf(m, draft);
	const dirtyCount = Object.keys(patch).length;
	const change = (next: Draft) => setDraft((d) => ({ ...d, ...next }));
	const save = async () => {
		if (await apply(patch)) setDraft({});
	};
	return (
		<div className="stack-16">
			<PendingRestartBanner m={m} />
			{error ? (
				<Banner kind="error" title="Not saved">
					{error}
				</Banner>
			) : null}
			<div className="mch-hwg">
				<div className="mch-hwcol">
					<CpuCard m={m} vcpus={draft.vcpus ?? m.vcpus} onChange={change} />
					<MemoryCard
						m={m}
						gb={draft.gb ?? m.memoryMiB / GIB_MIB}
						maxGb={draft.maxGb ?? m.maxMemoryMiB / GIB_MIB}
						onChange={change}
					/>
					<DisksCard m={m} />
					<CdCard m={m} />
				</div>
				<div className="mch-hwcol">
					<BootCard
						m={m}
						order={draft.bootOrder ?? m.bootOrder}
						onChange={change}
					/>
					<FirmwareCard m={m} />
					<NetworkCard m={m} />
					<DisplayCard
						keymap={draft.keymap ?? m.keymap ?? "en-us"}
						video={draft.video ?? (m.video === "vga" ? "vga" : "virtio")}
						onChange={change}
					/>
					<ClipboardCard m={m} />
					<StartupCard m={m} />
					<DangerCard />
				</div>
			</div>
			<FormFooter
				dirtyCount={dirtyCount}
				saving={busy}
				onSave={() => void save()}
				onDiscard={() => {
					setDraft({});
					setError(null);
				}}
			/>
		</div>
	);
}
