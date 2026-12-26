import { type AttentionItem, clockIn, type MemoryLimit } from "@neo/shared";
import type { ActivityViews } from "./views.js";

// One line under Attention on Home about a Claude limit, as the owner asked to be told: when the forecast says it runs out
// early, or from a percentage on. Only while the reading is young. No project is named, and there is no push message.

const HOUR = 3_600_000;
const FRESH_MS = 2 * HOUR;
const NAMES = { five_hour: "5-hour", seven_day: "weekly" } as const;

/** "on Thursday evening", where the owner is; without a zone, in the server's time. */
export function inWords(at: number, zone?: string): string {
	const { hour } = clockIn(at, zone);
	const weekday = new Intl.DateTimeFormat("en-GB", {
		weekday: "long",
		...(zone === undefined ? {} : { timeZone: zone }),
	}).format(at);
	const part =
		hour < 5 || hour >= 22
			? "night"
			: hour < 12
				? "morning"
				: hour < 17
					? "afternoon"
					: "evening";
	return `on ${weekday} ${part}`;
}

function titleOf(
	limit: MemoryLimit,
	name: string,
	warn: "runs-out" | "80" | "90",
	zone: string | undefined,
): string | null {
	const percent = limit.percent ?? 0;
	const reached = percent >= 100;
	if (warn === "runs-out") {
		if (reached) return `The ${name} Claude limit is reached`;
		const hits = limit.forecast?.hitsAt;
		return limit.forecast?.verdict === "runs-out" && hits
			? `The ${name} Claude limit is expected to be reached ${inWords(hits, zone)}`
			: null;
	}
	if (percent < Number(warn)) return null;
	return reached
		? `The ${name} Claude limit is reached`
		: `${Math.round(percent)} % of the ${name} Claude limit is used`;
}

export function limitAttention(
	views: Pick<ActivityViews, "settings" | "limits" | "zone">,
	clock: () => number,
): () => AttentionItem[] {
	return () => {
		const { warn, collect } = views.settings();
		if (warn === "off" || !collect.usage) return [];
		const now = clock();
		return views.limits(0).accounts.flatMap((account, index) =>
			account.limits.flatMap((limit): AttentionItem[] => {
				if (limit.window === "spend_limit") return [];
				// a limit that is reached stays reached until it resets, however old the reading
				const reached =
					limit.percent !== null &&
					limit.percent >= 100 &&
					limit.resetsAt !== null &&
					limit.resetsAt > now;
				if (
					limit.percent === null ||
					(!reached && now - limit.asOf >= FRESH_MS)
				)
					return [];
				const title = titleOf(limit, NAMES[limit.window], warn, views.zone());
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
