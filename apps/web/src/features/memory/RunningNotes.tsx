import type {
	MemoryNotesStatus,
	MemoryNotesWho,
	MemoryNoteUsage,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { RadioCards, Switch } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { nameOf } from "./model";
import { pauseWords } from "./notes-words";
import {
	memoryKeys,
	useComputers,
	useNames,
	useNotesStatus,
	useNoteUsage,
} from "./queries";
import { Group } from "./SettingsGroup";
import { visible } from "./safe-text";

const OPTIONS: { value: MemoryNotesWho; title: string; desc: string }[] = [
	{
		value: "off",
		title: "Off",
		desc: "No notes are written. Everything else in Memory works as before.",
	},
	{
		value: "computer",
		title: "While you work, on this computer",
		desc: "Claude Code on your computer writes them, with the small model Haiku.",
	},
	{
		value: "neod",
		title: "After the session, on neod",
		desc: "neod writes them 20 minutes after a session ends, together with the facts.",
	},
];

const Notice = ({ who }: { who: MemoryNotesWho }) => {
	if (who === "off") return null;
	return who === "computer" ? (
		<div className="mf-notice">
			<p>
				<b>Who pays:</b> your Claude plan. Where Claude Code runs with an API
				key, that key is billed instead.
			</p>
			<p>
				<b>What is sent:</b> what was said and done since the last call, the
				session’s summary so far and the titles of the last notes go to
				Anthropic through your own Claude Code. Keys and passwords are taken out
				before, and again before the note is stored on neod. Only folders you
				answered Yes.
			</p>
			<p>
				<b>When:</b> one call after each turn that did something or in which you
				typed something worth keeping, during a long turn at most every five
				minutes, before a compaction and once a helper agent has finished; at
				most 60 an hour for each project on a computer. None when Claude Code
				runs without a terminal (<span className="mono">claude -p</span>).
			</p>
		</div>
	) : (
		<div className="mf-notice">
			<p>
				<b>Who pays:</b> you, with your Assistant key, inside the monthly limit
				of Draw facts. It needs Draw facts to be on.
			</p>
			<p>
				<b>What is sent:</b> the conversation neod already sends to Anthropic to
				draw facts. The notes come back in the same answer.
			</p>
			<p>
				<b>Good to know:</b> a long session gets no notes back after a
				compaction, because they are written only when it has ended.
			</p>
		</div>
	);
};

/** What the last note call of a computer was paid with: Claude Code shows plan limits, or it runs with a key. */
function paysFor(usage: MemoryNoteUsage | undefined, device: string): string {
	let last: { day: string; plan: boolean } | undefined;
	for (const call of usage?.calls ?? [])
		if (call.device === device && (!last || call.day >= last.day)) last = call;
	if (!last)
		return "Pays with your Claude plan, or with its API key where it runs with one";
	return last.plan
		? "Pays with your Claude plan"
		: "Pays with its API key: each note call is billed to that key";
}

/** A choice here saves at once, so the arrow keys only move between the choices: Space, Enter or a click chooses. */
function arrowsOnlyMove(group: HTMLDivElement) {
	const onKey = (event: KeyboardEvent) => {
		const radios = [...group.querySelectorAll<HTMLInputElement>("input")];
		const at = radios.indexOf(event.target as HTMLInputElement);
		if (at < 0) return;
		const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[
			event.key
		];
		if (step) {
			event.preventDefault();
			radios[(at + step + radios.length) % radios.length]?.focus();
		} else if (event.key === "Enter") {
			event.preventDefault();
			radios[at]?.click();
		}
	};
	group.addEventListener("keydown", onKey);
	return () => group.removeEventListener("keydown", onKey);
}

export function RunningNotesCard() {
	const query = useNotesStatus();
	const status = query.data;
	const computers = useComputers().data?.filter((c) => c.removedAt === null);
	const names = useNames();
	const usage = useNoteUsage().data;
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [busy, setBusy] = useState(false);

	if (!status)
		return query.error ? (
			<Banner
				kind="error"
				title="Running notes cannot be read"
				action={
					<Button size="sm" onClick={() => void query.refetch()}>
						Try again
					</Button>
				}
			>
				{errorText(query.error)}
			</Banner>
		) : (
			<Skeleton kind="rows" />
		);

	const change = async (run: () => Promise<MemoryNotesStatus>) => {
		setBusy(true);
		try {
			// only what sends more asks; the server decides which that is
			const next = await retryAfterConfirm(run);
			queryClient.setQueryData(memoryKeys.notesStatus, next);
		} catch (cause) {
			if (!isConfirmCancelled(cause))
				toast(errorText(cause), { kind: "error" });
		} finally {
			setBusy(false);
			void queryClient.invalidateQueries({ queryKey: memoryKeys.notesStatus });
		}
	};

	return (
		<Group title="Running notes">
			{status.who === "computer"
				? status.paused.map((pause) => {
						const words = pauseWords(
							pause,
							visible(nameOf(names, pause.device)),
							computers?.find((c) => c.id === pause.device)?.lastSeenAt ?? null,
						);
						return (
							<Banner key={pause.device} kind={words.kind} title={words.title}>
								{words.text}
							</Banner>
						);
					})
				: null}
			{status.who === "neod" && !status.draws ? (
				<Banner kind="warn" title="neod writes no notes now">
					It needs “Draw facts” to be on, with an API key for the Assistant.
				</Banner>
			) : null}
			<p className="mm-p">
				Short notes of what happened in a session: what changed, what was found,
				what was decided. Claude gets them again at the next start, and after a
				compaction. Notes begin on the day you switch them on: older
				conversations get none.
			</p>
			<div className="mm-notes-opts" ref={arrowsOnlyMove}>
				<RadioCards
					name="running-notes"
					label="Running notes"
					options={OPTIONS}
					value={status.who}
					// not disabled while it saves: the focus would fall off the choice
					onValueChange={(value) => {
						if (!busy)
							void change(() =>
								trpcClient.memory.runningNotes.set.mutate({
									who: value as MemoryNotesWho,
								}),
							);
					}}
				/>
			</div>
			<Notice who={status.who} />
			{status.who === "off" || !computers ? null : (
				<>
					<h3 className="mm-h3">Computers</h3>
					{computers.length === 0 ? (
						<p className="mm-p dim">No computer is connected yet.</p>
					) : null}
					{computers.map((computer) => {
						const on = !status.except.includes(computer.id);
						return (
							<Switch
								key={computer.id}
								label={`Write notes on ${visible(computer.name)}`}
								desc={
									!on
										? "No notes on this computer"
										: status.who === "neod"
											? "neod writes its notes"
											: paysFor(usage, computer.id)
								}
								checked={on}
								disabled={busy}
								onChange={(event) =>
									void change(() =>
										trpcClient.memory.runningNotes.except.mutate({
											device: computer.id,
											except: !event.target.checked,
										}),
									)
								}
							/>
						);
					})}
				</>
			)}
		</Group>
	);
}
