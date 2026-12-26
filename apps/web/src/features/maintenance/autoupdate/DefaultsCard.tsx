import type {
	AutoUpdateDefaults,
	AutoUpdateMode,
	HostScope,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { Field, Switch } from "@/components/ui/fields";
import { Segmented } from "@/components/ui/segmented";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { useFollowing } from "@/lib/use-following";
import { useKeepMounted } from "@/lib/window";
import { MODE_HELP, MODE_LABEL } from "./labels";
import { autoUpdateKey } from "./queries";

import {
	draftOfSchedule,
	parseSchedule,
	parseWindow,
	ScheduleFields,
	WindowField,
} from "./ScheduleFields";

const MODES: AutoUpdateMode[] = ["off", "notify", "auto"];

/** The form's own values: the stored defaults as the fields hold them. */
const fieldsOf = (defaults: AutoUpdateDefaults) => ({
	mode: defaults.mode,
	schedule: draftOfSchedule(defaults.schedule),
	windowText: String(defaults.windowMinutes),
	allowRestart: defaults.allowRestart,
	allowReboot: defaults.allowReboot,
	stackBackup: defaults.stackBackup.enabled,
	selection: defaults.stackBackup.mounts === "stack-backup-selection",
	vmBackup: defaults.vmBackup.enabled,
	hostScope: defaults.hostScope,
});

/** The defaults of every item: all fields of spec 3.1. Saving sends the whole object. */
export function DefaultsCard({ defaults }: { defaults: AutoUpdateDefaults }) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	// A new stored value (from another tab) shows in every field that was not typed in.
	const form = useFollowing(fieldsOf(defaults));
	const {
		mode,
		schedule,
		windowText,
		allowRestart,
		allowReboot,
		stackBackup,
		selection,
		vmBackup,
		hostScope,
	} = form.value;
	const set = (patch: Partial<typeof form.value>) =>
		form.set((v) => ({ ...v, ...patch }));
	const [busy, setBusy] = useState(false);

	const parsed = parseSchedule(schedule);
	const minutes = parseWindow(windowText);

	const next: AutoUpdateDefaults | null =
		parsed && minutes !== null
			? {
					mode,
					schedule: parsed,
					windowMinutes: minutes,
					allowRestart,
					allowReboot,
					stackBackup: {
						enabled: stackBackup,
						// "Use the stack's backup selection" off: the stored list stays, or the project folder alone when there is none.
						mounts: selection
							? "stack-backup-selection"
							: Array.isArray(defaults.stackBackup.mounts)
								? defaults.stackBackup.mounts
								: ["project"],
					},
					vmBackup: { enabled: vmBackup },
					hostScope,
				}
			: null;
	const changed =
		next !== null && JSON.stringify(next) !== JSON.stringify(defaults);
	// a field that does not read (yet) is typed text all the same
	useKeepMounted(next === null || changed);

	async function save() {
		if (!next) return;
		setBusy(true);
		try {
			await retryAfterConfirm(() =>
				trpcClient.autoUpdate.setDefaults.mutate(next),
			);
			form.saved(form.value, fieldsOf(next));
			await queryClient.invalidateQueries({ queryKey: autoUpdateKey });
			toast("Auto-update defaults saved", { kind: "success" });
		} catch (cause) {
			toast("Could not save the defaults", {
				kind: "error",
				sub: errorText(cause),
			});
		} finally {
			setBusy(false);
		}
	}

	return (
		<Card
			title="Defaults"
			subtitle="What an item does when it has no setting of its own"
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
			<div className="stack-16">
				<Field label="Default mode" help={MODE_HELP[mode]}>
					<Segmented
						label="Default mode"
						options={MODES.map((m) => ({ value: m, label: MODE_LABEL[m] }))}
						value={mode}
						onValueChange={(v) => set({ mode: v as AutoUpdateMode })}
					/>
				</Field>
				<div className="au-grid">
					<ScheduleFields
						id="au-d"
						draft={schedule}
						onChange={(draft) => set({ schedule: draft })}
						afterTime={
							<WindowField
								id="au-d-window"
								text={windowText}
								onChange={(text) => set({ windowText: text })}
							/>
						}
					/>
				</div>
				<div className="stack-8">
					<Switch
						label="Allow updates that restart services"
						desc="Packages whose update restarts a service, and the services listed afterwards."
						checked={allowRestart}
						onChange={(e) => set({ allowRestart: e.target.checked })}
					/>
					<Switch
						label="Allow reboot if required"
						desc="The host reboots after the update when it needs one. Running machines stop first."
						checked={allowReboot}
						onChange={(e) => set({ allowReboot: e.target.checked })}
					/>
					<Switch
						label="Back up stacks before updating"
						desc="Stack data is copied to the Docker backup target first."
						checked={stackBackup}
						onChange={(e) => set({ stackBackup: e.target.checked })}
					/>
					<Switch
						label="Use the stack's backup selection"
						desc={
							!selection && Array.isArray(defaults.stackBackup.mounts)
								? `Only: ${defaults.stackBackup.mounts.join(", ")}. Choose the mounts of one stack in its own settings.`
								: "Off: only the project folder is copied. Choose the mounts of one stack in its own settings."
						}
						checked={selection}
						disabled={!stackBackup}
						onChange={(e) => set({ selection: e.target.checked })}
					/>
					<Switch
						label="Back up machines before updating"
						desc="A snapshot (or a backup) of the machine is made first."
						checked={vmBackup}
						onChange={(e) => set({ vmBackup: e.target.checked })}
					/>
				</div>
				<Field
					label="Host updates"
					help="Security: only updates from the security archive. A security kernel is installed only when a reboot is allowed; other kernels stay manual."
				>
					<Segmented
						label="Host updates"
						options={[
							{ value: "security", label: "Security only" },
							{ value: "all", label: "All updates" },
						]}
						value={hostScope}
						onValueChange={(v) => set({ hostScope: v as HostScope })}
					/>
				</Field>
				<ChangedMeanwhile show={form.meanwhile} onLoad={form.load} />
			</div>
		</Card>
	);
}
