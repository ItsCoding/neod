import {
	dayOf,
	type MemoryNotePause,
	type MemoryNoteUsage,
	type MemoryNoteWhy,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { Banner } from "@/components/ui/banner";
import { formatTime } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { nameOf, plural } from "./model";
import { memoryKeys, useComputers, useNames, useNotesStatus } from "./queries";
import { visible } from "./safe-text";

// What running notes used on the computers: calls and tokens. Claude Code's own numbers, never a price or a share of a limit.

const DAY_MS = 86_400_000;
const number = new Intl.NumberFormat("en-US");

const WHY: Record<MemoryNoteWhy, string> = {
	plan: "because the Claude plan was nearly used up",
	limited: "because Anthropic asked it to wait",
	busy: "because Anthropic was busy",
	failing: "because writing a note failed twice",
	away: "because it did not reach neod",
	refused: "because Anthropic refused the call",
	model: "because the Haiku model could not be used",
	agents: "for helper agents, because a session reached their limit",
};

const useUsage = (from: string, to: string) =>
	useQuery({
		queryKey: memoryKeys.noteUsage(from, to),
		queryFn: () => trpcClient.memory.runningNotes.usage.query({ from, to }),
	});

/** "2026-12-25" as a Date at noon, so that no zone moves it to another day. */
const noon = (day: string) => new Date(`${day}T12:00:00`);
const dayWords = (at: number) =>
	new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long" }).format(
		at,
	);

function pauseLine(pause: MemoryNotePause, computer: string): string {
	const to = pause.until === null ? "" : ` to ${formatTime(pause.until)}`;
	return `On ${dayWords(pause.since)} notes paused on ${computer} from ${formatTime(pause.since)}${to}, ${WHY[pause.why]}.`;
}

interface Row {
	device: string;
	paid: string;
	calls: number;
	input: number;
	output: number;
}

function rows(
	usage: MemoryNoteUsage,
	devices: string[],
	except: string[],
	project: string,
): Row[] {
	const calls = usage.calls.filter((c) => !project || c.project === project);
	const all = [...new Set([...devices, ...calls.map((c) => c.device)])];
	return all.map((device) => {
		const of = calls.filter((c) => c.device === device);
		const plan = of.some((c) => c.plan);
		const key = of.some((c) => !c.plan);
		const sum = (part: "calls" | "input" | "output") =>
			of.reduce((total, call) => total + call[part], 0);
		return {
			device,
			paid:
				plan && key
					? "Claude plan and API key"
					: plan
						? "Claude plan"
						: key
							? "API key"
							: except.includes(device)
								? "Switched off"
								: "No calls",
			calls: sum("calls"),
			input: sum("input"),
			output: sum("output"),
		};
	});
}

export function NotesUsageCard({ project }: { project: string }) {
	const now = Date.now();
	const today = dayOf(now, 0);
	const monthStart = `${today.slice(0, 8)}01`;
	const week = Array.from({ length: 7 }, (_, i) =>
		dayOf(now - (6 - i) * DAY_MS, 0),
	);
	const month = useUsage(monthStart, today);
	const days = useUsage(week[0] ?? today, today);
	const status = useNotesStatus().data;
	const computers = useComputers().data?.filter((c) => c.removedAt === null);
	const names = useNames();

	if (month.error)
		return (
			<Banner kind="error" title="What running notes used cannot be read" />
		);
	const usage = month.data;
	if (!usage) return null;
	const used = usage.calls.length + usage.notes + usage.pauses.length > 0;
	// nothing to say while notes are off and none were written
	if (!used && status?.who !== "computer") return null;

	const inProject = usage.calls.filter(
		(c) => !project || c.project === project,
	);
	const calls = inProject.reduce((total, call) => total + call.calls, 0);
	const perDay = week.map((day) => ({
		day,
		calls: (days.data?.calls ?? [])
			.filter((c) => c.day === day && (!project || c.project === project))
			.reduce((total, call) => total + call.calls, 0),
	}));
	const most = Math.max(1, ...perDay.map((d) => d.calls));
	const monthName = new Intl.DateTimeFormat("en-GB", { month: "long" }).format(
		now,
	);
	const table = rows(
		usage,
		computers?.map((c) => c.id) ?? [],
		status?.except ?? [],
		project,
	);

	return (
		<section className="card us-card" aria-label="Running notes">
			<div className="card-h">
				<h2 className="card-title">Running notes</h2>
			</div>
			<div className="card-b">
				<p className="mm-p">
					{monthName}:{" "}
					{project ? null : (
						<>
							<b>{plural(usage.notes, "note")}</b> from{" "}
							{plural(usage.sessions, "session")},{" "}
						</>
					)}
					<b>{plural(calls, "call")}</b> to Claude.
					{status?.who === "neod"
						? " Notes that neod writes are counted with “Draw facts”."
						: ""}
				</p>
				<h3 className="mm-h3">Calls on each of the last 7 days</h3>
				<ul className="mm-days">
					{perDay.map((d) => (
						<li key={d.day}>
							<span className="num">{number.format(d.calls)}</span>
							<i
								aria-hidden="true"
								style={{ height: `${(d.calls / most) * 64}px` }}
							/>
							<span>
								{new Intl.DateTimeFormat("en-GB", { weekday: "short" }).format(
									noon(d.day),
								)}
							</span>
						</li>
					))}
				</ul>
				<h3 className="mm-h3">By computer, {monthName}</h3>
				{/* it scrolls on a narrow screen: the keyboard reaches it */}
				<section
					className="tbl-scroll"
					aria-label="Calls by computer"
					// biome-ignore lint/a11y/noNoninteractiveTabindex: a part that scrolls has to take the focus
					tabIndex={0}
				>
					<table className="tbl compact">
						<thead>
							<tr>
								<th>Computer</th>
								<th>Paid by</th>
								<th className="r">Calls</th>
								<th className="r">Tokens read</th>
								<th className="r">Tokens written</th>
							</tr>
						</thead>
						<tbody>
							{table.map((row) => (
								<tr key={row.device}>
									<td>
										<bdi>{visible(nameOf(names, row.device))}</bdi>
									</td>
									<td>{row.paid}</td>
									<td className="r num">{number.format(row.calls)}</td>
									<td className="r num">{number.format(row.input)}</td>
									<td className="r num">{number.format(row.output)}</td>
								</tr>
							))}
						</tbody>
					</table>
				</section>
				<p className="t12 dim mt8">
					Counted from Claude’s own numbers.
					{usage.pauses
						.slice(0, 5)
						.map(
							(pause) =>
								` ${pauseLine(pause, visible(nameOf(names, pause.device)))}`,
						)
						.join("")}
				</p>
			</div>
		</section>
	);
}
