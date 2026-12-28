import { type ReactNode, useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useAppLogin } from "@/features/app-access/queries";
import { ConfirmCancelledError } from "@/features/auth/ConfirmDialog";
import { useKeepMounted } from "@/lib/window";
import { useAssistantApi } from "../api";
import {
	AUTO_CONFIRM,
	LEVEL_ORDER,
	LEVELS,
	levelChange,
	MODELS,
} from "../autonomy";
import {
	announceChatsChanged,
	useAssistantSettings,
	useAssistantWatch,
} from "../queries";
import { useKeyMutations, useKeyStatus, useSettingsSave } from "./data";
import { exportChats, REVOKE_AFTER_MS } from "./export";
import {
	DELETE_ALL_PHRASE,
	exportFileName,
	isSettingsDirty,
	type KeyForm,
	keyFormAfterRefusal,
	keyFormAfterSave,
	keyInputProblem,
	keyStatusText,
	monthMeter,
	SETTINGS_LIMITS,
	type SettingsField,
	type SettingsForm,
	settingsChange,
	settingsFormOf,
	settingsProblems,
} from "./logic";

// Settings: the model and the level new chats start with, the key, the cost warnings and the step limit, the always-ask list
// (read only) and the data (export, delete all chats). The form is saved as one write; the key and the data act at once.

const ALWAYS_ASKS = [
	[
		"Delete a machine or its disks",
		"The machine, its disks and its UEFI and TPM state.",
	],
	["Delete a snapshot", "A snapshot cannot be recreated once it is gone."],
	[
		"Reveal or export secrets",
		"Vault values, recovery keys, API tokens and passwords.",
	],
] as const;

const usd = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

export function SettingsPane({
	onAllChatsDeleted,
}: {
	onAllChatsDeleted(): void;
}) {
	const settings = useAssistantSettings();
	const save = useSettingsSave();
	const [draft, setDraft] = useState<Partial<SettingsForm> | null>(null);
	const [autoAsk, setAutoAsk] = useState(false);
	const [failure, setFailure] = useState<string | null>(null);

	const form: SettingsForm = { ...settingsFormOf(settings), ...draft };
	const problems = settingsProblems(form, settings.defaultModel);
	const dirty = isSettingsDirty(settings, form);
	useKeepMounted(dirty);
	const set = (patch: Partial<SettingsForm>) =>
		setDraft((current) => ({ ...current, ...patch }));

	const doSave = async () => {
		setFailure(null);
		if (Object.keys(problems).length > 0) return;
		try {
			await save.mutateAsync(settingsChange(settings, form));
			setDraft(null);
		} catch (cause) {
			setFailure(
				cause instanceof Error ? cause.message : "The settings were not saved.",
			);
		}
	};

	const pickLevel = (next: SettingsForm["defaultLevel"]) => {
		if (levelChange(form.defaultLevel, next) === "confirm") setAutoAsk(true);
		else set({ defaultLevel: next });
	};

	const field = (name: SettingsField) =>
		problems[name] ? <p className="asst-pane-err">{problems[name]}</p> : null;

	return (
		<div className="asst-pane">
			<div className="asst-pane-scroll scroll-thin">
				<div className="asst-pane-col">
					<div className="asst-pane-card">
						<div className="asst-pane-ch">Model</div>
						<div className="asst-pane-row">
							<div className="grow">
								<b>Default model</b>
								<span>
									{MODELS.find((entry) => entry.id === form.model)?.hint}
								</span>
							</div>
							<select
								className="asst-pane-in"
								aria-label="Default model"
								value={form.model}
								onChange={(event) =>
									set({ model: event.target.value as SettingsForm["model"] })
								}
							>
								{MODELS.map((entry) => (
									<option key={entry.id} value={entry.id}>
										Claude {entry.label}
									</option>
								))}
								{/* without an entry of its own a select shows its first one, as if that were saved */}
								{MODELS.some(
									(entry) => entry.id === settings.defaultModel,
								) ? null : (
									<option value={settings.defaultModel}>
										{settings.defaultModel}
									</option>
								)}
							</select>
						</div>
						{field("model")}
						<div className="asst-pane-help">
							Each chat can switch its own model from the composer. This is only
							where new chats start.
						</div>
					</div>

					<KeyCard />

					<div className="asst-pane-card">
						<div className="asst-pane-ch">Cost</div>
						<div className="asst-pane-note">
							<Icon name="info" size="sm" />
							<div>
								There is <b>no hard cap</b>. The Assistant never stops because
								of cost. It shows a banner and carries on.
							</div>
						</div>
						<NumberRow
							label="Warn when a chat passes"
							hint="One amber banner in that chat."
							name="warnChatUsd"
							value={form.warnChatUsd}
							unit="USD"
							prefix="$"
							onChange={(value) => set({ warnChatUsd: value })}
							error={field("warnChatUsd")}
						/>
						<NumberRow
							label="Warn when the month passes"
							hint="Counts the calendar month, all chats together."
							name="warnMonthUsd"
							value={form.warnMonthUsd}
							unit="USD"
							prefix="$"
							onChange={(value) => set({ warnMonthUsd: value })}
							error={field("warnMonthUsd")}
						/>
						<MonthMeter warnUsd={Number(form.warnMonthUsd)} />
					</div>

					<div className="asst-pane-card">
						<div className="asst-pane-ch">Limits</div>
						<NumberRow
							label="Maximum steps per run"
							hint={`A run stops with a banner after this many model steps. You can continue it from the chat. Allowed: 1 to ${SETTINGS_LIMITS.maxSteps.max.toLocaleString("en-US")}.`}
							name="maxSteps"
							value={form.maxSteps}
							unit="steps"
							onChange={(value) => set({ maxSteps: value })}
							error={field("maxSteps")}
						/>
						<div className="asst-pane-row">
							<span className="asst-pane-tile">
								<Icon name="lock" />
							</span>
							<div className="grow">
								<b>One run at a time</b>
								<span>
									While the Assistant works in one chat, the other chats wait.
									This keeps two runs from fighting over the same machine or
									console.
								</span>
							</div>
							<span className="asst-pane-badge">Fixed</span>
						</div>
					</div>

					<div className="asst-pane-card">
						<div className="asst-pane-ch">Autonomy</div>
						<div className="asst-pane-row">
							<div className="grow">
								<b>Default level for new chats</b>
								<span>
									Each chat can change its own level from the composer.
								</span>
							</div>
							<fieldset
								className="asst-seg asst-pane-seg"
								aria-label="Default autonomy level"
							>
								{LEVEL_ORDER.map((key) => (
									<button
										key={key}
										type="button"
										aria-pressed={form.defaultLevel === key}
										className={key === "auto" ? "is-auto" : ""}
										onClick={() => pickLevel(key)}
									>
										{LEVELS[key].label}
									</button>
								))}
							</fieldset>
						</div>
						<div
							className={`asst-pane-help asst-pane-lvl${form.defaultLevel === "auto" ? " is-auto" : ""}`}
						>
							{LEVELS[form.defaultLevel].tip}
						</div>
						<div className="asst-pane-ch asst-pane-ch-gap">
							Always asks, in every level <span className="grow" />
							<span className="asst-pane-badge">Fixed</span>
						</div>
						<ul className="asst-pane-ask">
							{ALWAYS_ASKS.map(([title, text]) => (
								<li key={title}>
									<Icon name="lock" size="sm" />
									<div>
										<b>{title}</b>
										<span>{text}</span>
									</div>
								</li>
							))}
						</ul>
						<div className="asst-pane-help">
							This list cannot be changed, and house rules cannot override it.
							The host shell follows the level: Ask and Normal ask for every
							command, Auto runs it unattended.
						</div>
					</div>

					<AppsCard />

					<DataCard onAllChatsDeleted={onAllChatsDeleted} />

					{dirty ? (
						<div className="asst-pane-savebar">
							<span className="asst-pane-state is-dirty">
								<span className="dot dot-warn" />
								Unsaved changes
							</span>
							{failure ? (
								<span className="asst-pane-err">{failure}</span>
							) : null}
							<span className="grow" />
							<Button size="sm" variant="ghost" onClick={() => setDraft(null)}>
								Discard
							</Button>
							<Button
								size="sm"
								variant="primary"
								disabled={Object.keys(problems).length > 0 || save.isPending}
								onClick={() => void doSave()}
							>
								Save
							</Button>
						</div>
					) : null}
				</div>
			</div>
			<ConfirmDialog
				open={autoAsk}
				onOpenChange={setAutoAsk}
				title={AUTO_CONFIRM.title}
				message={AUTO_CONFIRM.message}
				confirmLabel={AUTO_CONFIRM.confirmLabel}
				onConfirm={() => set({ defaultLevel: "auto" })}
			/>
		</div>
	);
}

/** The way to "Access to apps", while sign-in to apps is on. */
function AppsCard() {
	if (!useAppLogin()) return null;
	return (
		<div className="asst-pane-card">
			<div className="asst-pane-ch">
				Access to apps <span className="grow" />
				<Button size="sm" iconRight="arrow-up-right" asChild>
					<NavLink href="/assistant/apps">Open access to apps</NavLink>
				</Button>
			</div>
			<div className="asst-pane-help">
				The apps you let the Assistant use, and what it asked there.
			</div>
		</div>
	);
}

function NumberRow({
	label,
	hint,
	name,
	value,
	unit,
	prefix,
	onChange,
	error,
}: {
	label: string;
	hint: string;
	name: SettingsField;
	value: string;
	unit: string;
	prefix?: string;
	onChange(value: string): void;
	error: ReactNode;
}) {
	return (
		<>
			<div className="asst-pane-row">
				<div className="grow">
					<b>{label}</b>
					<span>{hint}</span>
				</div>
				<span className={`asst-pane-num${error ? " bad" : ""}`}>
					{prefix ? <i>{prefix}</i> : null}
					<input
						type="number"
						inputMode="decimal"
						name={name}
						aria-label={label}
						value={value}
						onChange={(event) => onChange(event.target.value)}
					/>
					<i>{unit}</i>
				</span>
			</div>
			{error}
		</>
	);
}

function MonthMeter({ warnUsd }: { warnUsd: number }) {
	const watch = useAssistantWatch();
	const spent = (watch.monthMicros ?? 0) / 1_000_000;
	const meter = monthMeter(spent, Number.isFinite(warnUsd) ? warnUsd : 0);
	return (
		<div className="asst-pane-month">
			<div className="asst-pane-month-top">
				<span>This month so far</span>
				<b>{usd(spent)}</b>
			</div>
			<div
				className={`asst-pane-meter${meter.over ? " is-over" : ""}`}
				role="img"
				aria-label={`${usd(spent)} spent this month`}
			>
				<i
					className="asst-pane-meter-fill"
					style={{ width: `${meter.fillPct.toFixed(1)}%` }}
				/>
				{meter.markPct === null ? null : (
					<i
						className="asst-pane-meter-mark"
						style={{ left: `${meter.markPct.toFixed(1)}%` }}
					/>
				)}
			</div>
			<div className="asst-pane-month-foot">
				<span>Calendar month, all chats</span>
				<span>
					{meter.markPct === null
						? "Monthly warning is off"
						: meter.over
							? `Over the warning level by ${usd(spent - warnUsd)}`
							: `${usd(warnUsd - spent)} below the warning level`}
				</span>
			</div>
		</div>
	);
}

function KeyCard() {
	const status = useKeyStatus();
	const mutate = useKeyMutations();
	const [form, setForm] = useState<KeyForm>({
		open: false,
		value: "",
		problem: null,
	});
	const [removing, setRemoving] = useState(false);
	const saved = status.data?.set === true;

	const send = async () => {
		const problem = keyInputProblem(form.value);
		if (problem)
			return setForm((current) => keyFormAfterRefusal(current, problem));
		try {
			await mutate.save.mutateAsync(form.value.trim());
			// The value leaves the screen with the save: the form closes and empties.
			setForm(keyFormAfterSave());
		} catch (cause) {
			if (cause instanceof ConfirmCancelledError) return;
			setForm((current) =>
				keyFormAfterRefusal(
					current,
					cause instanceof Error ? cause.message : "The key was not saved.",
				),
			);
		}
	};

	const remove = async () => {
		// A refusal reaches the confirm dialog, which stays open and shows it.
		await mutate.remove.mutateAsync();
	};

	return (
		<div className="asst-pane-card">
			<div className="asst-pane-ch">API key</div>
			<div className="asst-pane-row">
				<span className="asst-pane-tile">
					<Icon name="key" />
				</span>
				<div className="grow">
					<b>Anthropic API key</b>
					<span className="mono">
						{status.data ? keyStatusText(status.data) : "Checking the key…"}
					</span>
				</div>
				{saved ? (
					<div className="asst-pane-ctl">
						<Button
							size="sm"
							variant="secondary"
							onClick={() => setForm({ open: true, value: "", problem: null })}
						>
							Replace
						</Button>
						<Button size="sm" variant="ghost" onClick={() => setRemoving(true)}>
							Remove
						</Button>
					</div>
				) : null}
			</div>
			{status.data && (form.open || !saved) ? (
				<div className="asst-pane-keyform">
					<label className="asst-pane-l" htmlFor="asst-key-input">
						{saved ? "Replace key" : "Add key"}
					</label>
					<div className="asst-pane-keyrow">
						<input
							id="asst-key-input"
							className={`asst-pane-in mono${form.problem ? " bad" : ""}`}
							type="password"
							placeholder="sk-ant-…"
							autoComplete="off"
							spellCheck={false}
							aria-label={saved ? "Replace key" : "Add key"}
							value={form.value}
							onChange={(event) =>
								setForm((current) => ({
									...current,
									value: event.target.value,
									problem: null,
								}))
							}
							onKeyDown={(event) => {
								if (event.key === "Enter") {
									event.preventDefault();
									void send();
								}
							}}
						/>
						<Button
							size="sm"
							variant="primary"
							disabled={mutate.save.isPending}
							onClick={() => void send()}
						>
							Save key
						</Button>
						{saved ? (
							<Button
								size="sm"
								variant="ghost"
								onClick={() =>
									setForm({ open: false, value: "", problem: null })
								}
							>
								Cancel
							</Button>
						) : null}
					</div>
					<span className="asst-pane-help">
						Create a key in the Anthropic console and paste it here. Once saved
						it is never shown again.
					</span>
					{form.problem ? (
						<span className="asst-pane-err">{form.problem}</span>
					) : null}
				</div>
			) : null}
			{removing ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => !open && setRemoving(false)}
					title="Remove the API key?"
					message="The Assistant stops answering until you add a key again. Chats and memory are kept."
					confirmLabel="Remove key"
					danger
					onConfirm={remove}
				/>
			) : null}
			<div className="asst-pane-help asst-pane-ch-gap">
				The key is encrypted and is never shown again, not even to you. The neod
				host calls the model provider itself with it.
			</div>
		</div>
	);
}

function DataCard({ onAllChatsDeleted }: { onAllChatsDeleted(): void }) {
	const api = useAssistantApi();
	const watch = useAssistantWatch();
	const [exporting, setExporting] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);
	const chats = Object.values(watch.chats);

	const exportAll = async () => {
		setExporting(true);
		setNotice(null);
		try {
			// `chats.export`, not `chats.get`: reading a chat to export it must not count as seeing it.
			const details = await exportChats(api, chats);
			const blob = new Blob([JSON.stringify({ chats: details }, null, 2)], {
				type: "application/json",
			});
			const url = URL.createObjectURL(blob);
			const anchor = document.createElement("a");
			anchor.href = url;
			anchor.download = exportFileName(new Date());
			anchor.click();
			// Some browsers read the address after the click returns: it is revoked later, not at once.
			setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
		} catch {
			setNotice("The chats could not be exported.");
		} finally {
			setExporting(false);
		}
	};

	const deleteAll = async () => {
		let failed = 0;
		for (const chat of chats) {
			try {
				await api.chats.remove(chat.id);
			} catch {
				failed += 1;
			}
		}
		announceChatsChanged();
		onAllChatsDeleted();
		setNotice(
			failed === 0
				? "All chats deleted."
				: `${failed} chat${failed === 1 ? " was" : "s were"} not deleted (one that is running cannot be).`,
		);
	};

	return (
		<div className="asst-pane-card">
			<div className="asst-pane-ch">Data</div>
			<div className="asst-pane-row">
				<div className="grow">
					<b>Export chats</b>
					<span>
						{chats.length > 0
							? `${chats.length} chat${chats.length === 1 ? "" : "s"} as one JSON file, with their messages and tool calls.`
							: "There are no chats to export."}
					</span>
				</div>
				<Button
					size="sm"
					variant="secondary"
					icon="download"
					disabled={chats.length === 0 || exporting}
					onClick={() => void exportAll()}
				>
					Export
				</Button>
			</div>
			<div className="asst-pane-row">
				<div className="grow">
					<b>Delete all chats</b>
					<span>
						{chats.length > 0
							? `Removes ${chats.length} chat${chats.length === 1 ? "" : "s"} and their screenshots. Memory and house rules are kept.`
							: "Nothing to delete."}
					</span>
				</div>
				<Button
					size="sm"
					variant="danger"
					icon="trash"
					disabled={chats.length === 0}
					onClick={() => setConfirming(true)}
				>
					Delete all chats…
				</Button>
			</div>
			{notice ? (
				<p className="asst-pane-help" role="status">
					{notice}
				</p>
			) : null}
			<ConfirmDialog
				open={confirming}
				onOpenChange={setConfirming}
				title="Delete all chats?"
				message={`This removes ${chats.length} chat${chats.length === 1 ? "" : "s"} with their tool calls and screenshots. It cannot be undone. Memory and house rules stay.`}
				confirmLabel="Delete all chats"
				danger
				confirmText={DELETE_ALL_PHRASE}
				onConfirm={deleteAll}
			/>
		</div>
	);
}
