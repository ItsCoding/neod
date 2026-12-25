import { AssistantNeedsOwner, assistantQuestion } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { UIMessage } from "ai";
import { useId, useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { useAppLogin } from "@/features/app-access/queries";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { accessKey, leavesKey, useLeaves } from "./app-access";
import { type ToolView, toolView } from "./tools";

/** The times the owner can choose from, in minutes. */
const TIMES = [15, 30, 60];

export type AppAsk = { route: string; maxMinutes: number };

/** What the answer of a call says, when it is neod's own "nothing was sent, the owner is needed". */
function needsOwner(output: unknown): AssistantNeedsOwner | null {
	const text = (output as { text?: unknown } | null | undefined)?.text;
	if (typeof text !== "string") return null;
	try {
		return AssistantNeedsOwner.safeParse(JSON.parse(text)).data ?? null;
	} catch {
		return null;
	}
}

/** The row of an `app_request` that sent nothing: a plain line in place of neod's raw answer. */
export function appToolView(tool: ToolView): ToolView {
	return tool.name === "app_request" && needsOwner(tool.output)
		? {
				...tool,
				output: "Nothing was sent: the Assistant needs your OK first.",
			}
		: tool;
}

/**
 * The calls under which the owner is asked, by their tool call id: the newest `app_request` of each app, while its answer
 * says the owner is needed. Only which app and how long at most is taken from the chat.
 */
export function appAsksOf(messages: readonly UIMessage[]) {
	const newest = new Map<string, { id: string; ask: AppAsk | null }>();
	for (const message of messages) {
		for (const part of message.parts) {
			const tool = toolView(part as { type: string });
			if (tool?.name !== "app_request") continue;
			const route = (tool.input as { route?: unknown } | null | undefined)
				?.route;
			if (typeof route !== "string") continue;
			const answer = needsOwner(tool.output);
			newest.set(route, {
				id: tool.toolCallId,
				ask: answer ? { route, maxMinutes: answer.maxMinutes } : null,
			});
		}
	}
	return new Map(
		[...newest.values()].flatMap(({ id, ask }) =>
			ask ? [[id, ask] as const] : [],
		),
	);
}

/**
 * Whether the Assistant may use one app, asked of the owner. Every word comes from neod's own data, never from the chat.
 * Nothing while sign-in to apps is off.
 */
export function AppAccessCard(props: {
	chatId: string;
	route: string;
	maxMinutes: number;
}) {
	return useAppLogin() ? <Question {...props} /> : null;
}

function Question({
	chatId,
	route,
	maxMinutes,
}: {
	chatId: string;
	route: string;
	maxMinutes: number;
}) {
	const client = useQueryClient();
	const retry = useRetryAfterConfirm();
	const id = useId();
	const times = TIMES.filter((t) => t <= maxMinutes);
	const [minutes, setMinutes] = useState(times[0] ?? maxMinutes);
	const [dismissed, setDismissed] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const question = useQuery({
		queryKey: [...accessKey, "question", route],
		queryFn: () =>
			trpcClient.network.gateway.assistant.question.query({ route }),
	});
	const leaves = useLeaves().data;
	const about = question.data;
	if (dismissed || !about || !leaves) return null;
	const given = leaves.some(
		(l) => l.running && l.chatId === chatId && l.host === about.host,
	);
	if (given) return null;

	const words = assistantQuestion({ ...about, minutes });
	const allow = async () => {
		setBusy(true);
		setError(null);
		try {
			await retry(
				() =>
					trpcClient.network.gateway.assistant.allow.mutate({
						route,
						host: about.host,
						minutes,
						chatId,
					}),
				{ summary: [words], passkeyOnly: about.passkey },
			);
			await client.invalidateQueries({ queryKey: leavesKey });
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError))
				setError(errorText(cause, "The Assistant was not let in. Try again."));
		} finally {
			setBusy(false);
		}
	};

	return (
		<section className="asst-ap" aria-label={`Access to ${about.name}`}>
			<div className="asst-ap-h">
				<Icon name="shield" />
				<span className="grow">Access to an app</span>
			</div>
			{about.refused !== null ? (
				<div className="asst-ap-t">
					The Assistant cannot be given {about.name}: {about.refused}
				</div>
			) : (
				<>
					<div className="asst-ap-t">Let the Assistant use {about.name}?</div>
					<div className="asst-ap-b">{words}</div>
					<div className="asst-ap-a">
						<label className="asst-ac-time" htmlFor={id}>
							For how long
						</label>
						<select
							id={id}
							className="asst-ac-sel"
							value={minutes}
							onChange={(e) => setMinutes(Number(e.target.value))}
						>
							{(times.length ? times : [maxMinutes]).map((t) => (
								<option key={t} value={t}>
									{t} minutes
								</option>
							))}
						</select>
						{/* together, so that a narrow screen does not put them on two lines */}
						<span className="asst-ac-btns">
							<Button size="sm" onClick={() => setDismissed(true)}>
								Not now
							</Button>
							<Button
								size="sm"
								variant="primary"
								loading={busy}
								disabled={busy}
								onClick={() => void allow()}
							>
								Allow
							</Button>
						</span>
					</div>
				</>
			)}
			{error ? (
				<div className="asst-ap-n is-bad" role="alert">
					{error}
				</div>
			) : null}
		</section>
	);
}
