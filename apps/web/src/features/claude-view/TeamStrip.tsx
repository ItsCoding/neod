import type { CrewMember, CrewState } from "@neo/server";
import { agentColor } from "@neo/shared";
import { useState } from "react";
import { LaneView } from "./LaneView";

const STATE_WORD: Record<CrewMember["state"], string> = {
	busy: "working",
	idle: "idle",
	waiting: "waiting for you",
	finished: "finished",
	unknown: "",
};

/** The word after a member's name; nothing for a state neo does not know. */
export const stateWord = (state: CrewMember["state"]): string =>
	STATE_WORD[state];

function Member({
	member,
	open,
	onToggle,
}: {
	member: CrewMember;
	open: boolean;
	onToggle: () => void;
}) {
	const color = agentColor(member.color);
	const word = stateWord(member.state);
	const inner = (
		<>
			{color ? (
				<span className={`cv-dot is-${color}`} aria-hidden="true" />
			) : null}
			<b>{member.name}</b>
			{word ? <span className="cv-meta">{word}</span> : null}
		</>
	);
	// a member without a transcript to open is a label, not a button
	return member.lane ? (
		<button
			type="button"
			className={`cv-member${open ? " is-open" : ""}`}
			aria-expanded={open}
			onClick={onToggle}
		>
			{inner}
		</button>
	) : (
		<span className="cv-member">{inner}</span>
	);
}

/**
 * The team of the session: one row of members (scrolling inside itself, never the page), and below it the lane of the member the
 * owner tapped, one at a time. Hidden without a team. `open` and `onOpen` let the banner open a member's lane.
 */
export function TeamStrip({
	crew,
	open,
	onOpen,
}: {
	crew: CrewState | null;
	/** The lane of the open member; leave out to let the strip keep it. */
	open?: string | null;
	onOpen?: (lane: string | null) => void;
}) {
	const [own, setOwn] = useState<string | null>(null);
	const team = crew?.team;
	if (!team || team.members.length === 0) return null;
	const current = open !== undefined ? open : own;
	const set = (lane: string | null) => {
		setOwn(lane);
		onOpen?.(lane);
	};
	const shown = team.members.find((m) => m.lane && m.lane === current);
	return (
		<section className="cv-team" aria-label="Team">
			<div className="cv-team-row">
				{team.members.map((member) => (
					<Member
						key={member.name}
						member={member}
						open={shown?.name === member.name}
						onToggle={() =>
							set(shown?.name === member.name ? null : (member.lane ?? null))
						}
					/>
				))}
			</div>
			{shown?.lane ? (
				<div className="cv-team-panel">
					<div className="cv-team-head">
						<b>{shown.name}</b>
						<button type="button" className="cv-more" onClick={() => set(null)}>
							Close
						</button>
					</div>
					<LaneView agentId={shown.lane} />
				</div>
			) : null}
		</section>
	);
}
