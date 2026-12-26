import type {
	ClaudePluginStatus,
	ClaudeReloadResult,
	TerminalTarget,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Badge, type BadgeKind } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { useAccess } from "@/features/access/useAccess";
import { OwnerCommands } from "@/features/claude-view/OwnerCommands";
import { shellAnswers } from "@/features/terminal/new-session";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";

/**
 * neo's plugin for Claude Code, per machine: Install, Update and Remove it, and load it into the sessions that are already
 * running. Nothing here happens by itself; every button is a press of the owner. Shown only while the
 * `terminal` feature is on.
 */
export function ClaudePluginCard() {
	const features = useFeatures();
	if (!features?.includes("terminal")) return null;
	return <PluginCard />;
}

const statusKey = (target: string) => ["claude", "plugin", target] as const;

function PluginCard() {
	const targets = useQuery({
		queryKey: ["terminal", "targets"],
		queryFn: () => trpcClient.terminal.targets.list.query(),
	});
	const rows = (targets.data ?? []).filter(
		(target) => target.kind === "host" || target.kind === "vm",
	);
	return (
		<section>
			<Card
				title="Claude Code view"
				subtitle="neod's plugin tells the chat view the moment a session waits for you. Installing it edits the Claude Code settings of the machine's login user; Remove undoes it."
			>
				{rows.length === 0 ? (
					<p className="t12 muted">
						{targets.isPending ? "Loading…" : "No machine to show."}
					</p>
				) : (
					<div className="col g8">
						{rows.map((target) => (
							<TargetRow key={target.id} target={target} />
						))}
					</div>
				)}
				{rows.length > 0 ? (
					<OwnerCommands
						labels={Object.fromEntries(rows.map((t) => [t.id, t.label]))}
					/>
				) : null}
			</Card>
		</section>
	);
}

const CHIPS: Record<
	ClaudePluginStatus["state"],
	{ kind: BadgeKind; text: (status: ClaudePluginStatus) => string }
> = {
	installed: {
		kind: "success",
		text: (s) => `Installed (${s.installedVersion ?? s.bundleVersion})`,
	},
	outdated: {
		kind: "warn",
		text: (s) =>
			`Outdated (${s.installedVersion ?? "unknown"}, neod has ${s.bundleVersion})`,
	},
	modified: { kind: "warn", text: () => "Modified on the machine" },
	disabled: { kind: "warn", text: () => "Turned off in Claude Code" },
	"not-installed": { kind: "neutral", text: () => "Not installed" },
	"no-cli": { kind: "neutral", text: () => "Claude Code not found" },
	unreachable: { kind: "neutral", text: () => "Not reachable" },
};

type Action = "install" | "remove" | "load";

const HOME_PROBLEMS = {
	missing: "does not exist",
	"not-directory": "is not a folder",
	"not-yours": "belongs to another user",
} as const;

function plural(n: number, one: string, many: string): string {
	return `${n} ${n === 1 ? one : many}`;
}

/** What a Load did, as the toast says it: how many took it, and why the others did not. */
export function loadSummary(result: ClaudeReloadResult): {
	title: string;
	sub?: string;
} {
	let sent = 0;
	let busy = 0;
	let draft = 0;
	let waiting = 0;
	let unread = 0;
	let left = 0;
	for (const { outcome, pasted } of result.results) {
		if (pasted === true) left += 1;
		else if (outcome === "sent") sent += 1;
		else if (outcome === "busy") busy += 1;
		else if (outcome === "draft") draft += 1;
		else if (outcome === "waiting") waiting += 1;
		// a terminal session without Claude Code in it is not a skipped session
		else if (outcome !== "no-claude") unread += 1;
	}
	const retry = [
		busy > 0 ? `${busy} busy` : null,
		draft > 0 ? `${draft} with text in the prompt` : null,
		waiting > 0 ? `${waiting} waiting for an answer` : null,
		unread > 0 ? `${unread} could not be read` : null,
	].filter((part): part is string => part !== null);
	// the text was typed but Enter was not pressed: Load again would meet a draft, so the owner finishes it in the terminal
	const leftText =
		left > 0
			? `${left} with /reload-plugins left in the prompt, unsent (send or clear it in the terminal)`
			: null;
	return {
		title:
			sent > 0
				? `Loaded into ${plural(sent, "session", "sessions")}`
				: "No Claude Code session was loaded",
		...(retry.length > 0 || leftText
			? {
					sub: [
						retry.length > 0
							? `${retry.join(", ")}: press Load again when they are idle.`
							: null,
						leftText,
					]
						.filter((part): part is string => part !== null)
						.join(" "),
				}
			: {}),
	};
}

function TargetRow({ target }: { target: TerminalTarget }) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const [busy, setBusy] = useState<Action>();
	const [removing, setRemoving] = useState(false);
	const stopped = target.kind === "vm" && target.state === "stopped";
	// not where the server would refuse a shell (plain HTTP, the network only looks or hides it): every refusal is audited
	const access = useAccess();
	const refused = !shellAnswers(access, target.id, [target]);
	const status = useQuery({
		queryKey: statusKey(target.id),
		queryFn: () =>
			trpcClient.terminal.claude.plugin.status.query({ target: target.id }),
		enabled: !stopped && !refused,
		staleTime: 30_000,
	});
	// an answer from before the connection changed offers buttons that would be refused
	const data = refused ? undefined : status.data;

	const run = async (action: Action) => {
		setBusy(action);
		try {
			if (action === "load") {
				const result = await trpcClient.terminal.claude.plugin.reload.mutate({
					target: target.id,
				});
				const { title, sub } = loadSummary(result);
				toast(title, {
					kind: sub ? "warn" : "success",
					...(sub ? { sub } : {}),
				});
				await queryClient.invalidateQueries({ queryKey: statusKey(target.id) });
				return;
			}
			const next =
				action === "install"
					? await trpcClient.terminal.claude.plugin.install.mutate({
							target: target.id,
						})
					: await trpcClient.terminal.claude.plugin.remove.mutate({
							target: target.id,
						});
			queryClient.setQueryData(statusKey(target.id), next);
		} catch (error) {
			toast.error(
				action === "install"
					? "Could not install"
					: action === "remove"
						? "Could not remove"
						: "Could not load",
				error,
			);
		} finally {
			setBusy(undefined);
		}
	};

	const button = (action: Action, label: string, danger = false) => (
		<Button
			size="sm"
			variant={danger ? "ghost" : action === "load" ? "secondary" : "primary"}
			loading={busy === action}
			disabled={busy !== undefined && busy !== action}
			// Remove asks a plain question first (no password: none of these ask for one)
			onClick={() =>
				action === "remove" ? setRemoving(true) : void run(action)
			}
		>
			{label}
		</Button>
	);

	let chip: React.ReactNode = null;
	let buttons: React.ReactNode = null;
	if (stopped) chip = <span className="t12 muted">Machine is stopped</span>;
	else if (refused)
		chip = (
			<span className="t12 muted">
				{access?.shellTransport === false
					? "Open neod over HTTPS to see this."
					: "Open neod from your LAN to see this."}
			</span>
		);
	else if (!data)
		chip = (
			<span className="t12 muted">
				{status.isError ? "Not reachable" : "Checking…"}
			</span>
		);
	else {
		const spec = CHIPS[data.state];
		chip = (
			<Badge kind={spec.kind} sq>
				{spec.text(data)}
			</Badge>
		);
		const load = (
			<>
				{button(
					"load",
					data.notLoaded > 0
						? `Load into ${plural(data.notLoaded, "running session", "running sessions")}`
						: "Load into running sessions",
				)}
			</>
		);
		switch (data.state) {
			case "installed":
				buttons = (
					<>
						{load}
						{button("remove", "Remove", true)}
					</>
				);
				break;
			case "outdated":
			case "modified":
			case "disabled":
				buttons = (
					<>
						{button("install", "Update")}
						{button("remove", "Remove", true)}
					</>
				);
				break;
			case "not-installed":
				buttons = button("install", "Install");
				break;
			default:
				buttons = null;
		}
	}

	return (
		<div className="col g8">
			<div className="row g8 wrap-f between">
				<div className="row g8 wrap-f min0">
					<b>{target.label}</b>
					{chip}
				</div>
				{buttons ? <div className="row g8 wrap-f">{buttons}</div> : null}
			</div>
			{data?.state === "installed" && data.homeProblem ? (
				<span className="t12 muted">
					The home folder of the login user on {target.label}{" "}
					{HOME_PROBLEMS[data.homeProblem]}, so the plugin has nowhere to write
					and no events reach neod. neod does not change accounts; fix the home
					folder there.
				</span>
			) : null}
			{data?.state === "installed" &&
			!data.homeProblem &&
			data.events !== "off" ? (
				<span className="t12 muted">
					{data.events === "socket"
						? "Live events: by socket"
						: "Live events: by file (slower)"}
				</span>
			) : null}
			{data?.state === "installed" && !data.jq ? (
				<span className="t12 muted">
					jq is not installed on {target.label}: the plugin sends fewer details,
					so a /clear or a rate limit shows up later. neod does not install it;
					install jq there to get them.
				</span>
			) : null}
			{data?.state === "installed" && !data.perl ? (
				<span className="t12 muted">
					perl is not installed on {target.label}, or it lacks the
					IO::Socket::UNIX module: events go by file and arrive up to 2 seconds
					late. neod does not install it.
				</span>
			) : null}
			{removing ? (
				<ConfirmDialog
					open
					danger
					title={`Remove the plugin from ${target.label}?`}
					message="Claude Code there stops telling neod when a session waits for you. Sessions that are running keep working. Install puts the plugin back."
					confirmLabel="Remove plugin"
					onConfirm={() => run("remove")}
					onOpenChange={(open) => {
						if (!open) setRemoving(false);
					}}
				/>
			) : null}
		</div>
	);
}
