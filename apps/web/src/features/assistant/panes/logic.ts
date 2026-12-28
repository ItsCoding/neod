import {
	type AssistantModel,
	type AssistantSettings,
	AutonomyLevel,
	type MemoryEntry,
} from "@neo/shared";

// The rules of the three panes (memory, house rules, settings) as plain functions, so the rules are tested without a page. The
// limits mirror the server's (`SETTINGS_LIMITS` and the memory caps in apps/server/src/assistant); the server still decides, these
// only spare the owner a round trip and say the same thing the server would.

/** The server's bounds (apps/server/src/assistant/settings.ts). */
export const SETTINGS_LIMITS = {
	houseRulesChars: 8_000,
	maxSteps: { min: 1, max: 1_000 },
	usd: { max: 1_000_000 },
} as const;

/** The server's memory caps (apps/server/src/assistant/memory.ts): what the owner may write by hand. */
export const MEMORY_LIMITS = { ownerChars: 2_000 } as const;

export const DELETE_ALL_PHRASE = "delete all chats";

const MODEL_IDS: readonly AssistantModel[] = [
	"claude-sonnet-5-6",
	"claude-opus-5-6",
	"claude-haiku-5-5",
];

/** Memory entries that match a search, newest first. The search looks at the text and at the title of the chat it came from. */
export function visibleMemories(
	entries: readonly MemoryEntry[],
	query: string,
): MemoryEntry[] {
	const needle = query.trim().toLowerCase();
	return entries
		.filter(
			(entry) =>
				needle === "" ||
				`${entry.text} ${entry.sourceTitle ?? ""}`
					.toLowerCase()
					.includes(needle),
		)
		.slice()
		.sort((a, b) => b.createdAt - a.createdAt);
}

/** The line above the list: "7 memories", or "2 of 7" while a search is on. */
export function memoryCountText(
	shown: number,
	total: number,
	query: string,
): string {
	if (query.trim() !== "") return `${shown} of ${total}`;
	return total === 1 ? "1 memory" : `${total} memories`;
}

/** Why a memory text cannot be saved, or null when it can (the server trims and makes it one line; empty is refused). */
export function memoryProblem(text: string): string | null {
	const clean = text.trim();
	if (clean === "") return "Type what the Assistant should remember.";
	if ([...clean].length > MEMORY_LIMITS.ownerChars) {
		return `A memory can be ${MEMORY_LIMITS.ownerChars.toLocaleString("en-US")} characters at most.`;
	}
	return null;
}

/** Characters of the house rules, and why they cannot be saved (null when they can). */
export function rulesProblem(text: string): string | null {
	if (text.length > SETTINGS_LIMITS.houseRulesChars) {
		return `The house rules can be ${SETTINGS_LIMITS.houseRulesChars.toLocaleString("en-US")} characters at most. Shorten them first.`;
	}
	return null;
}

/** The settings form: numbers stay text while the owner types them. */
export type SettingsForm = {
	model: AssistantModel;
	defaultLevel: AutonomyLevel;
	warnChatUsd: string;
	warnMonthUsd: string;
	maxSteps: string;
};

export type SettingsField = keyof SettingsForm;

export function settingsFormOf(settings: AssistantSettings): SettingsForm {
	return {
		model: settings.defaultModel,
		defaultLevel: settings.defaultLevel,
		warnChatUsd: String(settings.warnChatUsd),
		warnMonthUsd: String(settings.warnMonthUsd),
		maxSteps: String(settings.maxSteps),
	};
}

/** A whole-dollar or cent amount: positive, at most the server's bound, decimals allowed. */
function usdProblem(text: string, what: string): string | null {
	const value = Number(text);
	if (text.trim() === "" || !Number.isFinite(value))
		return `${what} must be a number.`;
	if (value <= 0) return `${what} must be more than 0.`;
	if (value > SETTINGS_LIMITS.usd.max) {
		return `${what} must be ${SETTINGS_LIMITS.usd.max.toLocaleString("en-US")} at most.`;
	}
	return null;
}

/** What is wrong with the form, field by field. Empty means the form can be saved. `saved`: the model the server holds now. */
export function settingsProblems(
	form: SettingsForm,
	saved?: string,
): Partial<Record<SettingsField, string>> {
	const problems: Partial<Record<SettingsField, string>> = {};
	// an unchanged model is not written, also one this page does not know
	if (form.model !== saved && !MODEL_IDS.includes(form.model))
		problems.model = "Pick one of the models.";
	if (!AutonomyLevel.safeParse(form.defaultLevel).success) {
		problems.defaultLevel = "Pick Ask, Normal or Auto.";
	}
	const chat = usdProblem(form.warnChatUsd, "The chat warning");
	if (chat) problems.warnChatUsd = chat;
	const month = usdProblem(form.warnMonthUsd, "The month warning");
	if (month) problems.warnMonthUsd = month;
	const steps = Number(form.maxSteps);
	const { min, max } = SETTINGS_LIMITS.maxSteps;
	if (
		form.maxSteps.trim() === "" ||
		!Number.isInteger(steps) ||
		steps < min ||
		steps > max
	) {
		problems.maxSteps = `Maximum steps must be a whole number from ${min} to ${max.toLocaleString("en-US")}.`;
	}
	return problems;
}

/** The settings the form would store, as the server's partial write: only the fields that differ from what is saved. */
export function settingsChange(
	saved: AssistantSettings,
	form: SettingsForm,
): Partial<AssistantSettings> {
	const change: Partial<AssistantSettings> = {};
	if (form.model !== saved.defaultModel) change.defaultModel = form.model;
	if (form.defaultLevel !== saved.defaultLevel) {
		change.defaultLevel = form.defaultLevel;
	}
	if (Number(form.warnChatUsd) !== saved.warnChatUsd) {
		change.warnChatUsd = Number(form.warnChatUsd);
	}
	if (Number(form.warnMonthUsd) !== saved.warnMonthUsd) {
		change.warnMonthUsd = Number(form.warnMonthUsd);
	}
	if (Number(form.maxSteps) !== saved.maxSteps) {
		change.maxSteps = Number(form.maxSteps);
	}
	return change;
}

export const isSettingsDirty = (saved: AssistantSettings, form: SettingsForm) =>
	Object.keys(settingsChange(saved, form)).length > 0;

/** The month's meter: the fill, where the warning mark sits and whether the month is over the warning. Percentages of the top. */
export function monthMeter(
	spentUsd: number,
	warnUsd: number,
): { fillPct: number; markPct: number | null; over: boolean; top: number } {
	const top = Math.max(warnUsd * 1.25, spentUsd * 1.15, 10);
	return {
		fillPct: Math.min(100, (spentUsd / top) * 100),
		markPct: warnUsd > 0 ? (warnUsd / top) * 100 : null,
		over: warnUsd > 0 && spentUsd >= warnUsd,
		top,
	};
}

/** The key format the server accepts (apps/server/src/assistant/apikey.ts). The key itself is never shown back. */
const KEY_FORMAT = /^sk-ant-[A-Za-z0-9_-]{16,300}$/;

export function keyInputProblem(value: string): string | null {
	if (KEY_FORMAT.test(value.trim())) return null;
	return "That does not look like an Anthropic key. It starts with sk-ant- and has no spaces.";
}

/** What the key card says. Only the last four characters ever appear, and only as the status the server sends. */
export function keyStatusText(status: {
	set: boolean;
	endsIn: string | null;
}): string {
	if (status.set && status.endsIn) return `Saved, ends in ${status.endsIn}`;
	if (status.set) return "Saved";
	return "No key saved. The Assistant cannot answer until you add one.";
}

/** The key form after a save: closed and empty, so the value is never kept on screen once it is stored. */
export type KeyForm = { open: boolean; value: string; problem: string | null };

export const keyFormAfterSave = (): KeyForm => ({
	open: false,
	value: "",
	problem: null,
});

/** The key form after a refused save: still open, the value kept for correction, the sentence shown. */
export const keyFormAfterRefusal = (
	form: KeyForm,
	problem: string,
): KeyForm => ({
	...form,
	problem,
});

/** The file name of the chats export for a day (local date). */
export function exportFileName(day: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `neo-assistant-chats-${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}.json`;
}
