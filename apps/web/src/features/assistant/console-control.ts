import type { ChatState } from "@neo/shared";
import { WAIT_WORDS } from "./slot";

// Who holds the console of the machine a run works on. One status source: the run's state (the watch and the stream say it).
// The only thing kept locally is the owner's request that the run has not answered yet (a Take over waits for the next step
// boundary), so the page can show "Pausing" and keep the input off until the run really is paused.

export type ControlMode =
	/** No run is active: the pane shows the live screen, view only, and no agent marker. */
	| "idle"
	/** The Assistant drives; the screen is view only. */
	| "driving"
	/**
	 * The run waits for the owner's answer to an approval. It is at a step boundary already and cannot pause further, so Take over is
	 * not offered; the screen is view only until the owner answers (the answer is the chat's, not the console's).
	 */
	| "waiting"
	/** Take over was asked; the run pauses at the next step boundary. Input stays off until it has. */
	| "pausing"
	/** The run is paused: the owner holds the console and the Assistant's input tools are refused (server side). */
	| "owner"
	/** Hand back was asked; the run has not continued yet. Input is off again at once. */
	| "handing-back"
	/** The run is ending; nothing to drive any more. */
	| "stopping";

export type ControlRequest = {
	kind: "take-over" | "hand-back";
	/** The state the run was in when the owner asked; the request is old as soon as the run is in another family of states. */
	from: ChatState;
};

type Family = "driving" | "waiting" | "owner" | "stopping" | "idle";

const familyOf = (state: ChatState | null): Family => {
	switch (state) {
		case "running":
			return "driving";
		case "waiting":
			return "waiting";
		case "paused":
			return "owner";
		case "stopping":
			return "stopping";
		default:
			return "idle";
	}
};

/** The mode of the pane for the run's state and the owner's unanswered request, if any. A request from an earlier state is ignored. */
export function controlMode(
	state: ChatState | null,
	request: ControlRequest | null = null,
): ControlMode {
	const family = familyOf(state);
	const fresh = request !== null && familyOf(request.from) === family;
	switch (family) {
		case "driving":
			return fresh && request?.kind === "take-over" ? "pausing" : "driving";
		case "waiting":
			return "waiting";
		case "owner":
			return fresh && request?.kind === "hand-back" ? "handing-back" : "owner";
		case "stopping":
			return "stopping";
		default:
			return "idle";
	}
}

/**
 * The request to keep once the run said its state: dropped as soon as the run is in another family of states (it was answered,
 * or the run ended or was changed from another tab), so an old request never turns a later driving phase into "pausing".
 */
export function settleRequest(
	state: ChatState | null,
	request: ControlRequest | null,
): ControlRequest | null {
	if (!request) return null;
	return familyOf(request.from) === familyOf(state) ? request : null;
}

/** The request a click makes, or null when that action is not offered in this state (take over only while the Assistant drives, hand back only while the owner holds control). */
export function startRequest(
	kind: ControlRequest["kind"],
	state: ChatState,
	current: ControlRequest | null = null,
): ControlRequest | null {
	const mode = controlMode(state, current);
	if (kind === "take-over" && mode === "driving") return { kind, from: state };
	if (kind === "hand-back" && mode === "owner") return { kind, from: state };
	return null;
}

/** noVNC takes the owner's mouse and keyboard only while the owner holds the console. Every other mode is view only. */
export const isInteractive = (mode: ControlMode): boolean => mode === "owner";
export const isViewOnly = (mode: ControlMode): boolean => !isInteractive(mode);

export const canTakeOver = (mode: ControlMode): boolean => mode === "driving";
export const canHandBack = (mode: ControlMode): boolean => mode === "owner";
export const canStop = (mode: ControlMode): boolean =>
	mode === "driving" ||
	mode === "waiting" ||
	mode === "pausing" ||
	mode === "owner" ||
	mode === "handing-back";

/** The agent marker (ring, chip, last action) shows while a run is active; the owner's control dims it, and no run means none. */
export const showsAgentMarker = (mode: ControlMode): boolean => mode !== "idle";
export const dimsAgentMarker = (mode: ControlMode): boolean =>
	mode === "owner" || mode === "handing-back";

/** The words of the mode strip: what is happening and what it means for the owner's mouse and keyboard. */
export function modeText(
	mode: ControlMode,
	machine: string | null,
): { title: string; hint: string } {
	const name = machine ?? "the machine";
	switch (mode) {
		case "driving":
			return {
				title: "Assistant is driving",
				hint: "View only. Take over to use the mouse and keyboard.",
			};
		case "waiting":
			return WAIT_WORDS.console;
		case "pausing":
			return {
				title: "Pausing at the next step",
				hint: "The Assistant finishes its current step first. Input stays off until then.",
			};
		case "owner":
			return {
				title: "You have control",
				hint: `Mouse and keyboard go to ${name}. The Assistant is paused.`,
			};
		case "handing-back":
			return {
				title: "Handing back",
				hint: "The Assistant continues from the screen as you left it.",
			};
		case "stopping":
			return {
				title: "Stopping",
				hint: "The Assistant is finishing. The screen is view only.",
			};
		default:
			return {
				title: "No run is active",
				hint: `The live screen of ${name}. Open it in Machines to use it.`,
			};
	}
}
