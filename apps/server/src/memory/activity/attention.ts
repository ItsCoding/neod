import type { AttentionItem, MemoryLimit } from "@neo/shared";
import type { ActivityViews } from "./views.js";

// One line under Attention on Home about a Claude limit, as the owner asked to be told: when the forecast says it runs out
// early, or from a percentage on. Only while the reading is young. No project is named, and there is no push message.

const HOUR = 3_600_000;
const FRESH_MS = 2 * HOUR;
const NAMES = { five_hour: "5-hour", seven_day: "weekly" } as const;

/** "on Thursday evening", in the server's time. */
function inWords(at: number): string {
	const date = new Date(at);
	const hour = date.getHours();
	const part =
		hour < 5 || hour >= 22
			? "night"
			: hour < 12
				? "morning"
				: hour < 17
					? "afternoon"
					: "evening";
	return `on ${date.toLocaleDateString("en-GB", { weekday: "long" })} ${part}`;
}

function titleOf(
	limit: MemoryLimit,
	name: string,
	warn: "runs-out" | "80" | "90",
): string | null {
	const percent = limit.percent ?? 0;
	const reached = percent >= 100;
	if (warn === "runs-out") {
		if (reached) return `The ${name} Claude limit is reached`;
		const hits = limit.forecast?.hitsAt;
		return limit.forecast?.verdict === "runs-out" && hits
			? `The ${name} Claude limit is expected to be reached ${inWords(hits)}`
			: null;
	}
	if (percent < Number(warn)) return null;
	return reached
		? `The ${name} Claude limit is reached`
		: `${Math.round(percent)} % of the ${name} Claude limit is used`;
}

export function limitAttention(
	views: Pick<ActivityViews, "settings" | "limits">,
	clock: () => number,
): () => AttentionItem[] {
	return () => {
		const { warn, collect } = views.settings();
		if (warn === "off" || !collect.usage) return [];
		const now = clock();
		return views.limits(0).accounts.flatMap((account, index) =>
			account.limits.flatMap((limit): AttentionItem[] => {
				if (limit.window === "spend_limit") return [];
				if (limit.percent === null || now - limit.asOf >= FRESH_MS) return [];
				const title = titleOf(limit, NAMES[limit.window], warn);
				return title === null
					? []
					: [
							{
								id: `memory-limit:${index + 1}:${limit.window}`,
								level: "warn",
								title,
								detail: "Usage in Memory shows who used it and when it resets.",
								href: "/memory/usage",
							},
						];
			}),
		);
	};
}
