import type { AssistantModel, AutonomyLevel } from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { ConfirmDialog, Sheet } from "@/components/ui/dialog";
import { Menu } from "@/components/ui/menu";
import {
	AUTO_CONFIRM,
	chipLabel,
	LEVEL_ORDER,
	LEVELS,
	levelChange,
	MODELS,
	modelLabel,
	OPUS_NOTE,
	webGrantNote,
} from "./autonomy";

// The model menu and the Ask, Normal, Auto switch of the prompt bar (decided 2026-11-21: they live under the text field,
// next to the attach button, not in the header). Auto is drawn in the warning colour and asks before it is switched on.

/** The Ask, Normal, Auto switch. Clicking Auto asks first (the host shell caveat is said there); the other levels switch at once. */
export function AutonomySwitch({
	level,
	disabled,
	onChange,
}: {
	level: AutonomyLevel;
	disabled?: boolean;
	onChange(level: AutonomyLevel): void;
}) {
	const [confirming, setConfirming] = useState(false);
	const pick = (next: AutonomyLevel) => {
		const change = levelChange(level, next);
		if (change === "confirm") setConfirming(true);
		else if (change === "apply") onChange(next);
	};
	return (
		<>
			<fieldset className="asst-seg" aria-label="Autonomy">
				{LEVEL_ORDER.map((key) => (
					<button
						key={key}
						type="button"
						aria-pressed={level === key}
						className={key === "auto" ? "is-auto" : ""}
						title={LEVELS[key].tip}
						disabled={disabled}
						onClick={() => pick(key)}
					>
						{LEVELS[key].label}
					</button>
				))}
			</fieldset>
			<ConfirmDialog
				open={confirming}
				onOpenChange={setConfirming}
				title={AUTO_CONFIRM.title}
				message={AUTO_CONFIRM.message}
				confirmLabel={AUTO_CONFIRM.confirmLabel}
				onConfirm={() => onChange("auto")}
			/>
		</>
	);
}

/** The model chip with its menu. */
export function ModelMenu({
	model,
	disabled,
	onChange,
}: {
	model: AssistantModel;
	disabled?: boolean;
	onChange(model: AssistantModel): void;
}) {
	return (
		<Menu
			label="Model for this chat"
			align="start"
			trigger={
				<button
					type="button"
					className="asst-chip"
					title="Model for this chat"
					disabled={disabled}
				>
					{modelLabel(model)}
					<Icon name="chevron-down" />
				</button>
			}
			items={[
				{ heading: "Model for this chat" },
				...MODELS.map((entry) => ({
					label: `Claude ${entry.label}${entry.id === "claude-sonnet-5-6" ? " (default)" : ""}`,
					checked: entry.id === model,
					onSelect: () => onChange(entry.id),
				})),
				{ heading: OPUS_NOTE },
			]}
		/>
	);
}

/**
 * The phone's prompt bar has one combined chip ("Normal · Sonnet 5.6") that opens a sheet with the levels (with their
 * descriptions) and the models. Auto keeps its warning colour on the chip, and asks before it is chosen.
 */
export function PhoneChip({
	model,
	level,
	disabled,
	onModel,
	onLevel,
	webGranted = false,
	onRevokeWeb,
}: {
	model: AssistantModel;
	level: AutonomyLevel;
	disabled?: boolean;
	onModel(model: AssistantModel): void;
	onLevel(level: AutonomyLevel): void;
	/** The chat has the conversation's grant of web access: it shows in the sheet with its revoke (the desktop has a chip in the header). */
	webGranted?: boolean;
	onRevokeWeb?(): void;
}) {
	const [open, setOpen] = useState(false);
	const [confirming, setConfirming] = useState(false);
	return (
		<>
			<button
				type="button"
				className={`asst-chip${level === "auto" ? " is-auto" : ""}`}
				disabled={disabled}
				onClick={() => setOpen(true)}
			>
				{chipLabel(level, model)}
				<Icon name="chevron-down" />
			</button>
			<Sheet
				open={open}
				onOpenChange={setOpen}
				title="Autonomy and model"
				subtitle="For this chat only."
			>
				<div className="asst-sheet">
					<fieldset className="asst-sheet-g" aria-label="Autonomy">
						{LEVEL_ORDER.map((key) => (
							<button
								key={key}
								type="button"
								aria-pressed={level === key}
								className={`asst-sheet-i${key === "auto" ? " is-auto" : ""}`}
								onClick={() => {
									const change = levelChange(level, key);
									if (change === "confirm") {
										setOpen(false);
										setConfirming(true);
									} else if (change === "apply") onLevel(key);
								}}
							>
								<b>{LEVELS[key].label}</b>
								<span>{LEVELS[key].tip}</span>
							</button>
						))}
					</fieldset>
					{webGranted ? (
						<fieldset className="asst-sheet-g" aria-label="Web access">
							<button
								type="button"
								className="asst-sheet-i"
								aria-label={`${webGrantNote(level).label}. Revoke`}
								onClick={() => {
									onRevokeWeb?.();
									setOpen(false);
								}}
							>
								<b>{webGrantNote(level).label}</b>
								<span>
									{webGrantNote(level).tip.replace("Click to", "Tap to")}
								</span>
							</button>
						</fieldset>
					) : null}
					<fieldset className="asst-sheet-g" aria-label="Model">
						{MODELS.map((entry) => (
							<button
								key={entry.id}
								type="button"
								aria-pressed={model === entry.id}
								className="asst-sheet-i"
								onClick={() => onModel(entry.id)}
							>
								<b>{entry.label}</b>
								<span>{entry.hint}</span>
							</button>
						))}
					</fieldset>
				</div>
			</Sheet>
			<ConfirmDialog
				open={confirming}
				onOpenChange={setConfirming}
				title={AUTO_CONFIRM.title}
				message={AUTO_CONFIRM.message}
				confirmLabel={AUTO_CONFIRM.confirmLabel}
				onConfirm={() => onLevel("auto")}
			/>
		</>
	);
}
