import type {
	AutoUpdateDefaults,
	AutoUpdateMode,
	HostScope,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, Switch } from "@/components/ui/fields";
import { Segmented } from "@/components/ui/segmented";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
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

/** The defaults of every item: all fields of spec 3.1. Saving sends the whole object. */
export function DefaultsCard({ defaults }: { defaults: AutoUpdateDefaults }) {
	// A new stored value (after a save, or from another tab) starts the form again.
	return <DefaultsForm key={JSON.stringify(defaults)} defaults={defaults} />;
}

function DefaultsForm({ defaults }: { defaults: AutoUpdateDefaults }) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const [mode, setMode] = useState(defaults.mode);
	const [schedule, setSchedule] = useState(draftOfSchedule(defaults.schedule));
	const [windowText, setWindowText] = useState(String(defaults.windowMinutes));
	const [allowRestart, setAllowRestart] = useState(defaults.allowRestart);
	const [allowReboot, setAllowReboot] = useState(defaults.allowReboot);
	const [stackBackup, setStackBackup] = useState(defaults.stackBackup.enabled);
	const [selection, setSelection] = useState(
		defaults.stackBackup.mounts === "stack-backup-selection",
	);
	const [vmBackup, setVmBackup] = useState(defaults.vmBackup.enabled);
	const [hostScope, setHostScope] = useState<HostScope>(defaults.hostScope);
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
						onValueChange={(v) => setMode(v as AutoUpdateMode)}
					/>
				</Field>
				<div className="au-grid">
					<ScheduleFields
						id="au-d"
						draft={schedule}
						onChange={setSchedule}
						afterTime={
							<WindowField
								id="au-d-window"
								text={windowText}
								onChange={setWindowText}
							/>
						}
					/>
				</div>
				<div className="stack-8">
					<Switch
						label="Allow updates that restart services"
						desc="Packages whose update restarts a service, and the services listed afterwards."
						checked={allowRestart}
						onChange={(e) => setAllowRestart(e.target.checked)}
					/>
					<Switch
						label="Allow reboot if required"
						desc="The host reboots after the update when it needs one. Running machines stop first."
						checked={allowReboot}
						onChange={(e) => setAllowReboot(e.target.checked)}
					/>
					<Switch
						label="Back up stacks before updating"
						desc="Stack data is copied to the Docker backup target first."
						checked={stackBackup}
						onChange={(e) => setStackBackup(e.target.checked)}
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
						onChange={(e) => setSelection(e.target.checked)}
					/>
					<Switch
						label="Back up machines before updating"
						desc="A snapshot (or a backup) of the machine is made first."
						checked={vmBackup}
						onChange={(e) => setVmBackup(e.target.checked)}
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
						onValueChange={(v) => setHostScope(v as HostScope)}
					/>
				</Field>
			</div>
		</Card>
	);
}
