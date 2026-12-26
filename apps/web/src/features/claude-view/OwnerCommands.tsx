import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { useMovedOn } from "@/lib/use-following";
import { useKeepMounted } from "@/lib/window";
import { COMMAND_NAME } from "./composer-input";

const KEY = ["claude", "bridge", "commands"] as const;
const SUMMARY = ["Change which commands the chat may run in Claude Code"];
const MAX = 50;

const MACHINE_TEXT = {
	configured: "Updated",
	unreachable: "Not reachable: updated next time it is installed",
	failed: "Failed",
} as const;

/** Why `name` cannot be added, or null. The server checks the same rules again. */
export function commandProblem(
	name: string,
	taken: readonly string[],
	safe: readonly string[],
	blocked: readonly string[],
): string | null {
	if (name === "") return null;
	if (!COMMAND_NAME.test(name))
		return "Use lower case letters, digits, : _ - and start with a letter.";
	// the server holds the same rule: the blocked names however separated, and every command of the neo mod
	const squash = (n: string) => n.replace(/[:_-]/g, "");
	if (
		blocked.some((b) => squash(b) === squash(name)) ||
		/^neo(?:[:_-]|$)/.test(name)
	)
		return "That command can only be run in the terminal.";
	if (safe.includes(name)) return "That command is always allowed.";
	if (taken.includes(name)) return "It is in the list already.";
	if (taken.length >= MAX) return `The list holds at most ${MAX} commands.`;
	return null;
}

/**
 * The commands the chat view may run in Claude Code besides the always-allowed ones: the owner's plugin
 * commands. Saving takes the password once; neo then writes the list into every machine's mod config, and the mod reads it again
 * by itself.
 */
export function OwnerCommands({
	labels = {},
}: {
	/** machine id -> its name, for the result lines */
	labels?: Record<string, string>;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const query = useQuery({
		queryKey: KEY,
		queryFn: () => trpcClient.claudeBridge.commands.get.query(),
	});
	const [draft, setDraft] = useState<string[] | null>(null);
	const [typed, setTyped] = useState("");
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [result, setResult] = useState<Record<string, string> | null>(null);
	useKeepMounted(draft !== null);
	const moved = useMovedOn(query.data?.commands, draft !== null);

	if (query.isPending)
		return <p className="t12 muted">Loading the command list…</p>;
	if (!query.data)
		return <p className="t12 muted">The command list could not be loaded.</p>;

	const { safe, blocked } = query.data;
	const list = draft ?? query.data.commands;
	const name = typed.trim().replace(/^\//, "");
	const problem = commandProblem(name, list, safe, blocked);
	const add = () => {
		if (name === "" || problem) return;
		setDraft([...list, name]);
		setTyped("");
		setResult(null);
	};
	const save = async () => {
		if (!draft) return;
		setSaving(true);
		setError(null);
		try {
			const saved = await retryAfterConfirm(
				() => trpcClient.claudeBridge.commands.set.mutate({ commands: draft }),
				{ summary: SUMMARY },
			);
			queryClient.setQueryData(KEY, {
				...query.data,
				commands: saved.commands,
			});
			setDraft((now) => (now === draft ? null : now));
			moved.saved(saved.commands);
			setResult(saved.machines);
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError))
				setError(errorText(cause, "The list could not be saved."));
		} finally {
			setSaving(false);
		}
	};

	return (
		<div className="col g8 cv-owner-cmds">
			<b>Commands the chat may run</b>
			<span className="t12 muted">
				Add plugin commands only (a built-in of Claude Code cannot be added).
				Always allowed: {safe.map((c) => `/${c}`).join(" ")}. Never from the
				chat: {blocked.map((c) => `/${c}`).join(" ")}.
			</span>
			<div className="row g8 wrap-f">
				{list.length === 0 ? (
					<span className="t12 muted">No other command is allowed.</span>
				) : (
					list.map((command) => (
						<span key={command} className="cv-chip">
							/{command}
							<button
								type="button"
								className="cv-more"
								aria-label={`Stop allowing /${command}`}
								onClick={() => {
									setDraft(list.filter((c) => c !== command));
									setResult(null);
								}}
							>
								×
							</button>
						</span>
					))
				)}
			</div>
			<ChangedMeanwhile
				show={
					moved.movedOn &&
					JSON.stringify(list) !== JSON.stringify(query.data.commands) &&
					!saving
				}
				onLoad={() => setDraft(null)}
			/>
			<form
				className="row g8 wrap-f"
				onSubmit={(event) => {
					event.preventDefault();
					add();
				}}
			>
				<input
					className="input"
					aria-label="Command name"
					aria-invalid={problem !== null}
					placeholder="forecast"
					value={typed}
					onChange={(event) => setTyped(event.target.value)}
					autoCapitalize="none"
					autoCorrect="off"
					spellCheck={false}
				/>
				<Button
					size="sm"
					type="submit"
					disabled={name === "" || problem !== null}
				>
					Add
				</Button>
			</form>
			{problem ? <span className="t12 cv-owner-problem">{problem}</span> : null}
			<div className="row g8 wrap-f">
				<Button
					size="sm"
					variant="primary"
					loading={saving}
					disabled={draft === null}
					onClick={() => void save()}
				>
					Save
				</Button>
				{draft ? (
					<Button size="sm" variant="ghost" onClick={() => setDraft(null)}>
						Discard
					</Button>
				) : null}
			</div>
			{error ? (
				<span className="t12 cv-owner-problem" role="alert">
					{error}
				</span>
			) : null}
			{result ? (
				<ul className="t12 muted cv-owner-result">
					{Object.entries(result).map(([machine, outcome]) => (
						<li key={machine}>
							{labels[machine] ?? machine}:{" "}
							{MACHINE_TEXT[outcome as keyof typeof MACHINE_TEXT] ?? outcome}
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
}
