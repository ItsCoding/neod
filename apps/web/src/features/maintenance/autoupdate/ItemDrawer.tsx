import type {
	AutoUpdateDefaults,
	AutoUpdateItemView,
	AutoUpdateMode,
	AutoUpdateOverrides,
	HostScope,
	MountChoice,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { Dialog } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/fields";
import { Segmented } from "@/components/ui/segmented";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { useFollowing } from "@/lib/use-following";
import {
	HOST_DOWNGRADE_NOTE,
	KERNEL_NOTE,
	KIND_LABEL,
	MODE_HELP,
	MODE_LABEL,
} from "./labels";
import { MountPicker } from "./MountPicker";
import { autoUpdateKey } from "./queries";
import { RunHistory } from "./RunHistory";
import {
	draftOfSchedule,
	parseSchedule,
	parseWindow,
	type ScheduleDraft,
	ScheduleFields,
	WindowField,
} from "./ScheduleFields";
import { VmSudoCard } from "./VmSudoCard";

/** What the owner has changed: null is "follow the defaults". Numbers stay text until they are checked. */
interface Draft {
	mode: AutoUpdateMode | null;
	schedule: ScheduleDraft | null;
	windowText: string | null;
	allowRestart: boolean | null;
	allowReboot: boolean | null;
	backupEnabled: boolean | null;
	backupMounts: MountChoice | null;
	hostScope: HostScope | null;
}

const draftOf = (o: AutoUpdateOverrides): Draft => ({
	mode: o.mode ?? null,
	schedule: o.schedule ? draftOfSchedule(o.schedule) : null,
	windowText: o.windowMinutes != null ? String(o.windowMinutes) : null,
	allowRestart: o.allowRestart ?? null,
	allowReboot: o.allowReboot ?? null,
	backupEnabled: o.backupEnabled ?? null,
	backupMounts: o.backupMounts ?? null,
	hostScope: o.hostScope ?? null,
});

/** The set values of a draft as overrides, or null while one of them is not valid. */
function setValues(d: Draft): AutoUpdateOverrides | null {
	const out: AutoUpdateOverrides = {};
	if (d.mode !== null) out.mode = d.mode;
	if (d.schedule !== null) {
		const schedule = parseSchedule(d.schedule);
		if (!schedule) return null;
		out.schedule = schedule;
	}
	if (d.windowText !== null) {
		const minutes = parseWindow(d.windowText);
		if (minutes === null) return null;
		out.windowMinutes = minutes;
	}
	if (d.allowRestart !== null) out.allowRestart = d.allowRestart;
	if (d.allowReboot !== null) out.allowReboot = d.allowReboot;
	if (d.backupEnabled !== null) out.backupEnabled = d.backupEnabled;
	if (d.backupMounts !== null) out.backupMounts = d.backupMounts;
	if (d.hostScope !== null) out.hostScope = d.hostScope;
	return out;
}

const stable = (o: object) =>
	JSON.stringify(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));

/** One overridable field: its value, whether it follows the defaults or is set here, and a reset. */
function OverrideRow({
	field,
	label,
	set,
	onReset,
	children,
}: {
	field: string;
	label: string;
	set: boolean;
	onReset: () => void;
	children: ReactNode;
}) {
	return (
		<div className="au-ov" data-testid={`au-ov-${field}`}>
			<div className="au-ov-h">
				<b>{label}</b>
				<Badge kind={set ? "info" : "neutral"}>
					{set ? "set here" : "inherited"}
				</Badge>
				{set ? (
					<Button
						size="sm"
						variant="ghost"
						aria-label={`Reset ${label.toLowerCase()}`}
						onClick={onReset}
					>
						Reset
					</Button>
				) : null}
			</div>
			{children}
		</div>
	);
}

/** off, notify and auto; `auto` can be disabled with the reason shown under the control. */
function ModeControl({
	value,
	modes,
	blocked,
	onChange,
}: {
	value: AutoUpdateMode;
	modes: AutoUpdateMode[];
	blocked: string | null;
	onChange: (mode: AutoUpdateMode) => void;
}) {
	return (
		<>
			{/* biome-ignore lint/a11y/useSemanticElements: a div group avoids fieldset's default styling */}
			<div className="seg" role="group" aria-label="Mode">
				{modes.map((m) => (
					<button
						key={m}
						type="button"
						aria-pressed={m === value}
						disabled={m === "auto" && blocked !== null}
						onClick={() => onChange(m)}
					>
						{MODE_LABEL[m]}
					</button>
				))}
			</div>
			<p className="help">
				{blocked !== null && modes.includes("auto")
					? blocked
					: MODE_HELP[value]}
			</p>
		</>
	);
}

/** The settings of one item: each field shows the value it has and where it comes from. */
export function ItemDrawer({
	item,
	defaults,
	onClose,
}: {
	item: AutoUpdateItemView;
	defaults: AutoUpdateDefaults;
	onClose: () => void;
}) {
	// Another item is another form; what is read again for the same one shows in the fields that were not changed.
	return (
		<ItemForm key={item.id} item={item} defaults={defaults} onClose={onClose} />
	);
}

function ItemForm({
	item,
	defaults,
	onClose,
}: {
	item: AutoUpdateItemView;
	defaults: AutoUpdateDefaults;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const form = useFollowing<Draft>(draftOf(item.overrides));
	const draft = form.value;
	const [busy, setBusy] = useState(false);
	const [releasing, setReleasing] = useState(false);
	const kind = item.kind;
	const patch = (change: Partial<Draft>) =>
		form.set((d) => ({ ...d, ...change }));

	const applies = {
		schedule: kind !== "container",
		restart: kind === "host" || kind === "vm",
		backup: kind === "stack" || kind === "vm",
		mounts: kind === "stack",
		scope: kind === "host",
	};
	const modes: AutoUpdateMode[] =
		kind === "container" ? ["off", "notify"] : ["off", "notify", "auto"];

	// The value a field shows: its own, or the default it follows.
	const mode = draft.mode ?? defaults.mode;
	const shownMode = modes.includes(mode) ? mode : "notify";
	const scheduleDraft = draft.schedule ?? draftOfSchedule(defaults.schedule);
	const windowText = draft.windowText ?? String(defaults.windowMinutes);
	const backupDefault =
		kind === "vm" ? defaults.vmBackup.enabled : defaults.stackBackup.enabled;

	const set = setValues(draft);
	const stored = Object.fromEntries(
		Object.entries(item.overrides).filter(
			([, v]) => v !== null && v !== undefined,
		),
	);
	const changed = set !== null && stable(set) !== stable(stored);

	/** The whole set of overrides: what is set now, and null for each stored one that was reset. */
	function overridesToSend(): AutoUpdateOverrides | null {
		if (!set) return null;
		const out: Record<string, unknown> = { ...set };
		for (const key of Object.keys(stored)) if (!(key in out)) out[key] = null;
		return out as AutoUpdateOverrides;
	}

	async function save() {
		const overrides = overridesToSend();
		if (!overrides) return;
		setBusy(true);
		try {
			await retryAfterConfirm(() =>
				trpcClient.autoUpdate.setItem.mutate({ itemId: item.id, overrides }),
			);
			form.saved(draft);
			await queryClient.invalidateQueries({ queryKey: autoUpdateKey });
			toast(`${item.name} saved`, { kind: "success" });
		} catch (cause) {
			toast("Could not save the settings", {
				kind: "error",
				sub: errorText(cause),
			});
		} finally {
			setBusy(false);
		}
	}

	async function release() {
		setReleasing(true);
		try {
			await retryAfterConfirm(() =>
				trpcClient.autoUpdate.releaseHold.mutate({ itemId: item.id }),
			);
			await queryClient.invalidateQueries({ queryKey: autoUpdateKey });
			toast(`${item.name} is released`, { kind: "success" });
		} catch (cause) {
			toast("Could not release the hold", {
				kind: "error",
				sub: errorText(cause),
			});
		} finally {
			setReleasing(false);
		}
	}

	return (
		<Dialog
			open
			drawer
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={item.name}
			subtitle={KIND_LABEL[kind]}
			footer={
				<Button
					variant="primary"
					loading={busy}
					disabled={busy || !changed}
					onClick={() => void save()}
				>
					Save
				</Button>
			}
		>
			<div className="stack-16" data-testid="au-drawer">
				{item.hold ? (
					<Banner
						kind="warn"
						title="Held"
						action={
							<Button
								size="sm"
								loading={releasing}
								disabled={releasing}
								onClick={() => void release()}
							>
								Release hold
							</Button>
						}
					>
						{item.hold.reason}
					</Banner>
				) : null}
				<ChangedMeanwhile show={form.meanwhile} onLoad={form.load} />
				{item.effective.clamp ? (
					<p className="help">{item.effective.clamp}.</p>
				) : null}
				{kind === "host" ? (
					<>
						<p className="help">{HOST_DOWNGRADE_NOTE}</p>
						<p className="help">{KERNEL_NOTE}</p>
					</>
				) : null}

				<OverrideRow
					field="mode"
					label="Mode"
					set={draft.mode !== null}
					onReset={() => patch({ mode: null })}
				>
					<ModeControl
						value={shownMode}
						modes={modes}
						blocked={item.autoBlocked}
						onChange={(m) => patch({ mode: m })}
					/>
				</OverrideRow>

				{applies.schedule ? (
					<>
						<OverrideRow
							field="schedule"
							label="Schedule"
							set={draft.schedule !== null}
							onReset={() => patch({ schedule: null })}
						>
							<div className="au-grid au-grid-2">
								<ScheduleFields
									id={`au-i-${item.id}`}
									draft={scheduleDraft}
									onChange={(next) => patch({ schedule: next })}
								/>
							</div>
						</OverrideRow>
						<OverrideRow
							field="windowMinutes"
							label="Window"
							set={draft.windowText !== null}
							onReset={() => patch({ windowText: null })}
						>
							<div className="au-grid au-grid-2">
								<WindowField
									id={`au-i-${item.id}-window`}
									text={windowText}
									onChange={(next) => patch({ windowText: next })}
								/>
							</div>
						</OverrideRow>
					</>
				) : null}

				{applies.restart ? (
					<>
						<OverrideRow
							field="allowRestart"
							label="Restart services"
							set={draft.allowRestart !== null}
							onReset={() => patch({ allowRestart: null })}
						>
							<Switch
								label="Allow updates that restart services"
								checked={draft.allowRestart ?? defaults.allowRestart}
								onChange={(e) => patch({ allowRestart: e.target.checked })}
							/>
						</OverrideRow>
						<OverrideRow
							field="allowReboot"
							label="Reboot"
							set={draft.allowReboot !== null}
							onReset={() => patch({ allowReboot: null })}
						>
							<Switch
								label="Allow reboot if required"
								checked={draft.allowReboot ?? defaults.allowReboot}
								onChange={(e) => patch({ allowReboot: e.target.checked })}
							/>
						</OverrideRow>
					</>
				) : null}

				{applies.scope ? (
					<OverrideRow
						field="hostScope"
						label="Host updates"
						set={draft.hostScope !== null}
						onReset={() => patch({ hostScope: null })}
					>
						<Segmented
							label="Host updates"
							options={[
								{ value: "security", label: "Security only" },
								{ value: "all", label: "All updates" },
							]}
							value={draft.hostScope ?? defaults.hostScope}
							onValueChange={(v) => patch({ hostScope: v as HostScope })}
						/>
						<p className="help">
							A safety bundle of the host's settings is always saved first.
						</p>
					</OverrideRow>
				) : null}

				{applies.backup ? (
					<OverrideRow
						field="backupEnabled"
						label="Safety copy"
						set={draft.backupEnabled !== null}
						onReset={() => patch({ backupEnabled: null })}
					>
						<Switch
							label={
								kind === "vm"
									? "Back up the machine before updating"
									: "Back up the stack before updating"
							}
							checked={draft.backupEnabled ?? backupDefault}
							onChange={(e) => patch({ backupEnabled: e.target.checked })}
						/>
					</OverrideRow>
				) : null}

				{applies.mounts ? (
					<OverrideRow
						field="backupMounts"
						label="Backup mounts"
						set={draft.backupMounts !== null}
						onReset={() => patch({ backupMounts: null })}
					>
						<MountPicker
							itemId={item.id}
							value={draft.backupMounts ?? defaults.stackBackup.mounts}
							onChange={(next) => patch({ backupMounts: next })}
						/>
					</OverrideRow>
				) : null}

				{kind === "vm" ? <VmSudoCard item={item} /> : null}

				<section className="au-card stack-8" aria-labelledby="au-hist-h">
					<h3 className="au-h" id="au-hist-h">
						History
					</h3>
					<RunHistory itemId={item.id} limit={10} />
				</section>
			</div>
		</Dialog>
	);
}
