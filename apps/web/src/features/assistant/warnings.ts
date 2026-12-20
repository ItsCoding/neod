import type { AssistantChat, AssistantSettings } from "@neo/shared";
import { usdToMicros } from "./money";
import { isActiveState, type StepLimitNotice } from "./run-view";

// The banners above the thread (spec 2.5). Warnings only: nothing here blocks a run. A banner is a pure function of the chat,
// the settings and the month's cost, so the thresholds are tested without a page.

export type Banner =
	| { kind: "step-limit"; steps: number; limit: number; key: string }
	| { kind: "chat-cost"; costMicros: number; warnUsd: number; key: string }
	| { kind: "month-cost"; monthMicros: number; warnUsd: number; key: string };

/** A chat has cost the warning amount or more. At the threshold itself the banner shows ("passes" in the spec is "reaches"). */
export const chatOverWarning = (
	costMicros: number,
	warnChatUsd: number,
): boolean => costMicros >= usdToMicros(warnChatUsd);

export const monthOverWarning = (
	monthMicros: number | null,
	warnMonthUsd: number,
): boolean => monthMicros !== null && monthMicros >= usdToMicros(warnMonthUsd);

/**
 * The banners to show for a chat. `dismissed` holds the keys the owner closed; a key includes the threshold, so editing a
 * threshold brings the banner back. The step-limit banner has no close button: it goes when the run moves on.
 */
export function computeBanners(input: {
	chat: Pick<AssistantChat, "id" | "state" | "costMicros"> | null;
	settings: Pick<AssistantSettings, "warnChatUsd" | "warnMonthUsd">;
	monthMicros: number | null;
	stepLimit: StepLimitNotice | null;
	dismissed: ReadonlySet<string>;
}): Banner[] {
	const { chat, settings, monthMicros, stepLimit, dismissed } = input;
	const out: Banner[] = [];
	if (chat && stepLimit && !isActiveState(chat.state)) {
		out.push({
			kind: "step-limit",
			steps: stepLimit.steps,
			limit: stepLimit.limit,
			key: `step-limit:${chat.id}`,
		});
	}
	if (chat && chatOverWarning(chat.costMicros, settings.warnChatUsd)) {
		const key = `chat-cost:${chat.id}:${settings.warnChatUsd}`;
		if (!dismissed.has(key)) {
			out.push({
				kind: "chat-cost",
				costMicros: chat.costMicros,
				warnUsd: settings.warnChatUsd,
				key,
			});
		}
	}
	if (
		monthMicros !== null &&
		monthOverWarning(monthMicros, settings.warnMonthUsd)
	) {
		const key = `month-cost:${settings.warnMonthUsd}`;
		if (!dismissed.has(key)) {
			out.push({
				kind: "month-cost",
				monthMicros,
				warnUsd: settings.warnMonthUsd,
				key,
			});
		}
	}
	return out;
}
