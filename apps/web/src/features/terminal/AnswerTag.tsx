import type { TargetAnswer, TerminalSession } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { trpcClient } from "@/lib/trpc";
import { ANSWER_LABEL, answerText } from "./answer-words";
import { targetsKey } from "./NewSessionDialog";
import "./answer-tag.css";

export function AnswerBadge({ answer }: { answer: TargetAnswer }) {
	return <Badge kind="warn">{ANSWER_LABEL[answer.state]}</Badge>;
}

function Named({
	session,
	answer,
}: {
	session: TerminalSession;
	answer: TargetAnswer;
}) {
	const targets = useQuery({
		queryKey: targetsKey,
		queryFn: () => trpcClient.terminal.targets.list.query(),
		enabled: session.target !== "host",
		staleTime: 15_000,
	});
	const target = targets.data?.find((t) => t.id === session.target);
	// what is known comes first: its box is away
	if (target?.away)
		return (
			<span title={`${target.away} is away. Your sessions are kept.`}>
				<Badge kind="warn">{`${target.away} is away`}</Badge>
				<span className="sr-only">. Your sessions are kept.</span>
			</span>
		);
	const name =
		session.target === "host" ? "This host" : (target?.label ?? session.target);
	const text = answerText(answer, name);
	return (
		<span title={text}>
			<AnswerBadge answer={answer} />
			{/* a live region reads every change out, and the seconds change at every look: they are left out here */}
			<span className="sr-only">. {answerText(answer, name, false)}</span>
		</span>
	);
}

/**
 * The tag of the session on screen, in the tab's status line and on the phone. The element is there all the time, empty as
 * usual, so that a screen reader is told when the tag appears.
 */
export function SessionAnswerTag({
	session,
}: {
	session: TerminalSession | null | undefined;
}) {
	return (
		<output className="trm-answer">
			{session?.answering ? (
				<Named session={session} answer={session.answering} />
			) : null}
		</output>
	);
}
