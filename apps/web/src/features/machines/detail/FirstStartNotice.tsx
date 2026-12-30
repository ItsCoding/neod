import type { FirstStart, MachineDetail } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { CodeBlock } from "@/components/ui/code-block";
import { ConfirmDialog } from "@/components/ui/dialog";
import type { KvItem } from "@/components/ui/kv";
import { detailKey, messageOf } from "@/features/machines/detail/queries";
import { trpcClient } from "@/lib/trpc";

type Texts = { title: string; text: string };

/** A reason as the server gives it, ended like a sentence: another one follows it. */
const sentence = (reason: string) =>
	/[.!?]$/.test(reason.trim()) ? reason.trim() : `${reason.trim()}.`;

/** What a first start waits for, or why the owner is asked; null when there is nothing to say on top of the page. */
function textsOf(m: MachineDetail, first: FirstStart): Texts | null {
	const from = first.source ?? "the machine it is a copy of";
	const on = m.state === "running";
	if (first.kind === "first") {
		if (first.state === "waiting")
			return {
				title: on ? "This is its first start" : "It waits for its first start",
				text: on
					? `The system makes the user${first.user ? ` ${first.user}` : ""} now. neod waits until the machine says that it is done, or until it has run for 15 minutes.`
					: `Start it: the system then makes the user${first.user ? ` ${first.user}` : ""}. neod waits until the machine says that it is done, or until it has run for 15 minutes.`,
			};
		if (first.state === "failed")
			return {
				title: "The first start did not work",
				text: `${sentence(first.reason ?? "The machine did not say why")} The user${first.user ? ` ${first.user}` : ""} may be missing. If you cannot sign in, delete this machine and create it again.`,
			};
		return null;
	}
	if (first.state === "waiting")
		return {
			title: on
				? "It is getting its own identity"
				: "It gets its own identity at its first start",
			text: `${on ? "This can take some minutes, with one restart." : `Start it while ${from} is off.`} Until it is through it has the name, machine ID and SSH host keys of ${from}, and may get the same address. That ends by itself, at the latest when the machine has run for 15 minutes.`,
		};
	if (first.state === "by-hand" || first.state === "failed")
		return {
			title: `It still has the identity of ${from}`,
			text: `${sentence(first.reason ?? "neod could not change it")} Run this in the machine, one line after the other, and press Done:`,
		};
	return null;
}

/**
 * The first start of a machine that neod set up, on top of its page while something is open: what it waits for, what has to wait with it, and
 * ending it. What is settled stands in the details (`firstStartFacts`).
 */
export function FirstStartNotice({ m }: { m: MachineDetail }) {
	const queryClient = useQueryClient();
	const [ending, setEnding] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const first = m.firstStart;
	const texts = first ? textsOf(m, first) : null;
	if (!first || !texts) return null;
	const waiting = first.state === "waiting";
	const isNew = first.kind === "first";

	async function done() {
		await trpcClient.machines.firstStart.done.mutate({ name: m.name });
		await queryClient.invalidateQueries({ queryKey: detailKey(m.name) });
	}
	async function settle() {
		setBusy(true);
		setError(null);
		try {
			await done();
		} catch (failure) {
			setError(messageOf(failure));
		} finally {
			setBusy(false);
		}
	}

	return (
		<section
			className={`mch-first${waiting ? "" : " is-open"}`}
			aria-label="First start"
		>
			<Icon name={waiting ? "hourglass" : "alert-triangle"} />
			<div className="grow min0 stack-8">
				<h2>{texts.title}</h2>
				<p>{texts.text}</p>
				{first.commands.length > 0 ? (
					<CodeBlock lang="sh" code={first.commands.join("\n")} />
				) : null}
				{waiting && isNew ? (
					<p className="dim">
						Snapshots, copies, images, backups and moves have to wait until
						then: the CD in its drive still holds what it needs for the sign-in,
						and a copy would keep that.
					</p>
				) : null}
				{error ? <Banner kind="error">{error}</Banner> : null}
				{/* a copy that waits ends by itself: the server refuses to end it, as its CD would still change it later */}
				{waiting && !isNew ? null : (
					<div>
						{waiting ? (
							<Button size="sm" onClick={() => setEnding(true)}>
								End the first start…
							</Button>
						) : (
							<Button size="sm" loading={busy} onClick={() => void settle()}>
								Done
							</Button>
						)}
					</div>
				)}
			</div>
			<ConfirmDialog
				open={ending}
				onOpenChange={setEnding}
				title={`End the first start of ${m.name}?`}
				message={`neod takes the CD with the set-up out of its drive and deletes it. If the machine has not read it yet, the user${first.user ? ` ${first.user}` : ""} is not made and nobody can sign in. If you can sign in already, nothing is lost. Snapshots, copies and backups are possible after it.`}
				confirmLabel="End the first start"
				onConfirm={done}
			/>
		</section>
	);
}

/** What came of a settled first start; `by-hand` is the owner's word for it, not the machine's. */
function outcome(first: FirstStart): string | null {
	const isNew = first.kind === "first";
	const byOwner = first.way === "by-hand";
	if (first.state === "given")
		return byOwner
			? "You ended it"
			: `Set up. The machine has not confirmed it${isNew ? ": try to sign in" : ""}`;
	if (first.state === "confirmed")
		return byOwner
			? "You marked it as done"
			: `Done${first.reason ? `. ${first.reason}` : ""}`;
	return null;
}

/** The settled first start in the machine's details: how to sign in, and what came of it. */
export function firstStartFacts(m: MachineDetail): KvItem[] {
	const first = m.firstStart;
	if (!first) return [];
	const said = outcome(first);
	return [
		...(first.user
			? [{ k: "Sign in as", value: first.user, mono: true, copy: first.user }]
			: []),
		...(said
			? [
					{
						k: first.kind === "first" ? "First start" : "Own identity",
						value: said,
					},
				]
			: []),
	];
}
