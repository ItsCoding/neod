import { VSCODE } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Card } from "@/components/ui/card";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { Field, Input } from "@/components/ui/fields";
import { FormFooter } from "@/components/ui/form-footer";
import { useToast } from "@/components/ui/toast";
import { useAppLogin } from "@/features/app-access/queries";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import {
	useVsCodeFeature,
	useVsCodeSettings,
	vscodeSettingsKey,
} from "@/features/terminal/vscode";
import { trpcClient } from "@/lib/trpc";
import { useMovedOn } from "@/lib/use-following";
import { errorText } from "./format";

/** The idle time after which neo stops a machine's VS Code server. Shown only while the `vscode` feature is on. */
export function VsCodeCard() {
	const featureOn = useVsCodeFeature();
	if (!featureOn) return null;
	return <VsCodeSettingsCard />;
}

function VsCodeSettingsCard() {
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const settings = useVsCodeSettings(true);
	const appLogin = useAppLogin();
	const [draft, setDraft] = useState<string>();
	const [saving, setSaving] = useState(false);
	const moved = useMovedOn(settings.data?.idleMinutes, draft !== undefined);

	const current = settings.data?.idleMinutes;
	const text = draft ?? (current === undefined ? "" : String(current));
	const minutes = Number(text);
	const valid =
		text.trim() !== "" &&
		Number.isInteger(minutes) &&
		minutes >= VSCODE.IDLE_MIN_MINUTES &&
		minutes <= VSCODE.IDLE_MAX_MINUTES;
	const dirty = draft !== undefined && text !== String(current ?? "");

	const save = async () => {
		if (!valid) return;
		setSaving(true);
		try {
			const next = await retryAfterConfirm(() =>
				trpcClient.vscode.settings.set.mutate({ idleMinutes: minutes }),
			);
			queryClient.setQueryData(vscodeSettingsKey, next);
			setDraft((now) => (now === draft ? undefined : now));
			moved.saved(next.idleMinutes);
			toast("VS Code settings saved", { kind: "success", duration: 1500 });
		} catch (error) {
			toast("Could not save", { kind: "error", sub: errorText(error) });
		} finally {
			setSaving(false);
		}
	};

	return (
		<section>
			<Card
				title="VS Code in neod"
				subtitle="The editor that “Open in VS Code” starts on a machine, for your terminal sessions."
			>
				<Field
					label="Stop an idle server after (minutes)"
					htmlFor="vsc-idle"
					help={`Between ${VSCODE.IDLE_MIN_MINUTES} and ${VSCODE.IDLE_MAX_MINUTES} minutes. The server is stopped when no editor has been open for this long, and started again the next time you open it.`}
					error={
						text !== "" && !valid
							? `Enter a whole number from ${VSCODE.IDLE_MIN_MINUTES} to ${VSCODE.IDLE_MAX_MINUTES}.`
							: undefined
					}
				>
					<Input
						id="vsc-idle"
						type="number"
						inputMode="numeric"
						min={VSCODE.IDLE_MIN_MINUTES}
						max={VSCODE.IDLE_MAX_MINUTES}
						value={text}
						disabled={settings.isPending}
						invalid={text !== "" && !valid}
						onChange={(event) => setDraft(event.target.value)}
					/>
				</Field>
				<p className="t12 muted">
					Extensions come from Open VSX only. neod does not use the Microsoft
					marketplace, whose terms do not allow it for code-server.
				</p>
				{appLogin ? (
					<p className="t12 muted">
						VS Code opens only in the neod desktop. Guests are not possible: it
						can run any command on this server.
					</p>
				) : null}
				<ChangedMeanwhile
					show={moved.movedOn && dirty && !saving}
					onLoad={() => setDraft(undefined)}
				/>
				<FormFooter
					dirtyCount={dirty ? 1 : 0}
					saving={saving}
					disabledReason={
						valid
							? undefined
							: `Enter a whole number from ${VSCODE.IDLE_MIN_MINUTES} to ${VSCODE.IDLE_MAX_MINUTES} first.`
					}
					onSave={() => void save()}
					onDiscard={() => setDraft(undefined)}
				/>
			</Card>
		</section>
	);
}
