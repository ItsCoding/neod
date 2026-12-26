import type { MemoryTimelineSettings } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useId } from "react";
import { Select, Switch } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/lib/errors";
import { formatClock } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { CountNoSwitch } from "./CountNoSwitch";
import { GithubCard } from "./GithubSettings";
import { memoryKeys, useComputers, useTimelineSettings } from "./queries";
import { Group } from "./SettingsGroup";
import { visible } from "./safe-text";

// What the timeline and the usage screen take and how they show it. Every change is saved at once.

function Pick({
	label,
	desc,
	value,
	options,
	onPick,
}: {
	label: string;
	desc?: string;
	value: string;
	options: [string, string][];
	onPick: (value: string) => void;
}) {
	const id = useId();
	return (
		<div className="switch-row mm-pick">
			<div className="min0">
				<label className="t" htmlFor={id}>
					{label}
				</label>
				{desc ? <div className="d">{desc}</div> : null}
			</div>
			<Select
				id={id}
				value={value}
				onChange={(event) => onPick(event.target.value)}
				options={options.map(([v, l]) => ({ value: v, label: l }))}
			/>
		</div>
	);
}

export function TimelineSettingsCards() {
	const settings = useTimelineSettings().data;
	const computers = useComputers().data?.filter((c) => c.removedAt === null);
	const queryClient = useQueryClient();
	const toast = useToast();
	if (!settings) return null;

	const save = async (patch: Partial<MemoryTimelineSettings>) => {
		const next = { ...settings, ...patch };
		queryClient.setQueryData(memoryKeys.timelineSettings, next);
		try {
			await trpcClient.memory.timeline.setSettings.mutate(next);
		} catch (cause) {
			toast(errorText(cause), { kind: "error" });
		}
		void queryClient.invalidateQueries({ queryKey: memoryKeys.all });
	};
	const { collect } = settings;
	const take = (patch: Partial<MemoryTimelineSettings["collect"]>) =>
		void save({ collect: { ...collect, ...patch } });

	return (
		<>
			<Group title="Timeline">
				<Switch
					label="Commits, changed lines and branches"
					desc="Taken from the repository on the computer. Never file contents."
					checked={collect.git}
					onChange={(event) => take({ git: event.target.checked })}
				/>
				<Switch
					label="Pull requests"
					desc="What your computers see while you work. neod can also ask GitHub, below."
					checked={collect.prs}
					onChange={(event) => take({ prs: event.target.checked })}
				/>
				<Pick
					label="A day ends at"
					desc="Work after midnight can count to the day before."
					value={String(settings.dayEnds)}
					options={[
						["0", "Midnight"],
						["4", formatClock("04:00")],
					]}
					onPick={(v) => void save({ dayEnds: v === "4" ? 4 : 0 })}
				/>
				<Pick
					label="A week starts on"
					value={String(settings.weekStarts)}
					options={[
						["1", "Monday"],
						["0", "Sunday"],
					]}
					onPick={(v) => void save({ weekStarts: v === "0" ? 0 : 1 })}
				/>
				<Switch
					label="A model writes the answer about last week"
					desc="Only when you ask. It sends that week’s titles, subjects, facts and notes to Anthropic, while “Draw facts” is on. Off: neod lists what happened."
					checked={settings.answer}
					onChange={(event) => void save({ answer: event.target.checked })}
				/>
			</Group>

			<GithubCard />

			<Group title="Usage">
				<Switch
					label="Collect tokens and limits"
					desc="For all computers together and each on its own."
					checked={collect.usage}
					onChange={(event) => take({ usage: event.target.checked })}
				/>
				{computers?.map((computer) => (
					<Switch
						key={computer.id}
						label={`From ${visible(computer.name)}`}
						desc="Tokens of the projects it sends, and the limits Claude Code reports there."
						checked={collect.usage && !collect.usageOff.includes(computer.id)}
						disabled={!collect.usage}
						onChange={(event) =>
							take({
								usageOff: event.target.checked
									? collect.usageOff.filter((id) => id !== computer.id)
									: [...collect.usageOff, computer.id],
							})
						}
					/>
				))}
				<CountNoSwitch />
				<Switch
					label="Show what it would cost"
					desc="An estimate at API list prices. A subscription is not billed per token."
					checked={settings.cost}
					onChange={(event) => void save({ cost: event.target.checked })}
				/>
				<Pick
					label="Forecast from"
					value={settings.basis}
					options={[
						["average", "The average since the window started"],
						["recent", "The last 2 hours"],
					]}
					onPick={(v) =>
						void save({ basis: v === "recent" ? "recent" : "average" })
					}
				/>
				<Pick
					label="Tell me"
					desc="A line under Attention on Home. No push message."
					value={settings.warn}
					options={[
						["off", "Not at all"],
						["runs-out", "When the forecast says it runs out early"],
						["80", "From 80 % used"],
						["90", "From 90 % used"],
					]}
					onPick={(v) =>
						void save({ warn: v as MemoryTimelineSettings["warn"] })
					}
				/>
			</Group>

			<Group title="Keeping and deleting">
				<p className="mm-p">
					The timeline and usage numbers are kept without a time limit; raw
					conversations as long as you set above. Deleting a project’s data also
					takes it out of the timeline and out of usage, your notes on that
					project included, and removes the files its computers wrote into Agent
					files. Other notes stay until you delete them.
				</p>
			</Group>
		</>
	);
}
