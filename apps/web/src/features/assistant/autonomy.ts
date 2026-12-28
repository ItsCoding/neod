import type { AssistantModel, AutonomyLevel } from "@neo/shared";

// The autonomy switch and the model menu of the prompt bar: the words, and the rule that Auto asks first. Whether a call runs or
// asks is the server's (`decideApproval` in @neo/shared); this file only says what the owner is told.

export const LEVEL_ORDER: readonly AutonomyLevel[] = ["ask", "normal", "auto"];

export const LEVELS: Record<AutonomyLevel, { label: string; tip: string }> = {
	ask: {
		label: "Ask",
		tip: "Ask: every change asks first. Reading and looking run without asking.",
	},
	normal: {
		label: "Normal",
		tip: "Normal: reads and safe changes run. Screen input into a machine you have not allowed, the host shell, and anything that deletes ask first.",
	},
	auto: {
		label: "Auto",
		tip: "Auto: everything runs without asking, including the host shell (root-equivalent), moving a machine you name to another box, and web searches. Deleting machines, disks, snapshots and stacks, and revealing secrets, still ask, but only for neod's own tools.",
	},
};

/** Said beside the choice of Opus: Anthropic serves it only with 30 days of data retention. */
export const OPUS_NOTE =
	"Opus needs Anthropic to keep what you send for 30 days.";

export const MODELS: readonly {
	id: AssistantModel;
	label: string;
	hint: string;
}[] = [
	{
		id: "claude-sonnet-5-6",
		label: "Sonnet 5.6",
		hint: "The default. Fast and good at clicking through installers.",
	},
	{
		id: "claude-opus-5-6",
		label: "Opus 5.6",
		hint: `The most careful. Costs about twice as much as Sonnet. ${OPUS_NOTE}`,
	},
	{
		id: "claude-haiku-5-5",
		label: "Haiku 5.5",
		hint: "The cheapest. For simple questions and lookups.",
	},
];

export const DEFAULT_MODEL: AssistantModel = "claude-sonnet-5-6";

export const modelLabel = (id: AssistantModel): string =>
	MODELS.find((model) => model.id === id)?.label ?? id;

/** What a click on a level does: nothing (already there), switch at once, or ask first (only Auto asks). */
export function levelChange(
	current: AutonomyLevel,
	next: AutonomyLevel,
): "none" | "apply" | "confirm" {
	if (current === next) return "none";
	return next === "auto" ? "confirm" : "apply";
}

/** The words of the Auto confirmation (spec 7.3: the host shell caveat is said here). */
export const AUTO_CONFIRM = {
	title: "Switch this chat to Auto?",
	message:
		"The Assistant will run commands without asking, including the host shell as root. It also moves a machine you name to another box without asking, which shuts the machine down while it moves. It still asks before it deletes machines, disks, snapshots or stacks and before it reveals secrets, but a host shell command can bypass those rules. In Auto the Assistant can search the web without asking, and pages it reads could try to steer it while it runs commands unattended.",

	confirmLabel: "Use Auto",
} as const;

/** The one chip of the phone prompt bar: "Normal · Sonnet 5.6". */
export const chipLabel = (level: AutonomyLevel, model: AssistantModel) =>
	`${LEVELS[level].label} · ${modelLabel(model)}`;

/**
 * How the conversation's grant of web access reads at a level (web access spec 4.1). The grant holds in Normal (and Auto has the web
 * anyway); in Ask the Assistant asks every time, so the stored grant does nothing there: the chip says so and stays, so that it can
 * still be taken back.
 */
export function webGrantNote(level: AutonomyLevel): {
	label: string;
	tip: string;
	/** True while the grant does nothing at this level. */
	inactive: boolean;
} {
	if (level === "ask")
		return {
			label: "Web: allowed in Normal",
			tip: "This conversation has web access allowed for Normal. In Ask the Assistant asks every time, so it does nothing until you switch back to Normal. Click to take it back.",
			inactive: true,
		};
	return {
		label: "Web: allowed",
		tip: "The Assistant may search the web and read pages in this conversation without asking. Click to take it back.",
		inactive: false,
	};
}
