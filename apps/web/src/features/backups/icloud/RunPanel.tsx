import type { ICloudActive } from "@neo/shared";
import { useId, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/fields";
import { Progress } from "@/components/ui/progress";
import {
	FullAccessOnly,
	useJobRefusal,
} from "@/features/access/FullAccessOnly";
import { trpcClient } from "@/lib/trpc";
import { formatBytes, formatTime, useZone } from "../shell/format";
import { StepList } from "../shell/job-progress";
import { useICloud, useICloudCall } from "./queries";

const count = (n: number) => n.toLocaleString("en-US");

/** The steps with the time of the next try on the one that waits, in the host's zone like every time in Backups. */
function namedSteps(active: ICloudActive, zone: string | undefined) {
	const at = active.retryAt;
	return at === null
		? active.steps
		: active.steps.map((s) =>
				s.id === "retry"
					? { ...s, label: `${s.label} at ${formatTime(at, zone)}` }
					: s,
			);
}

/** The step that runs now, in words; before the job has said anything, that it starts. */
function caption(steps: ReturnType<typeof namedSteps>, kind: string): string {
	const running = steps.filter((s) => s.state === "running").at(-1);
	if (running) return running.label;
	return kind === "test" ? "Testing the connection…" : "Starting…";
}

/** What is counted so far. Only the photo library has a total; Drive and the rest are a running count. */
function countWords(active: ICloudActive): string | null {
	const p = active.progress;
	if (!p) return null;
	return [
		active.phase === "library" && p.total
			? `Photos ${count(p.items)} of ${count(p.total)}`
			: `${count(p.checked)} files checked`,
		...(p.downloaded > 0
			? [`${count(p.downloaded)} new (${formatBytes(p.bytes)})`]
			: []),
		...(p.skipped > 0 ? [`${count(p.skipped)} could not be saved`] : []),
	].join(" · ");
}

function CodePrompt({ active }: { active: ICloudActive }) {
	// the page and the "Back up now" dialog can show it at the same time
	const id = useId();
	const [code, setCode] = useState("");
	const verify = useICloudCall((input: { jobId: string; code: string }) =>
		trpcClient.backups.icloud.verifyCode.mutate(input),
	);
	const prompt = active.code;
	if (!prompt) return null;
	return (
		<form
			className="stack-12"
			onSubmit={(event) => {
				event.preventDefault();
				verify.mutate(
					{ jobId: active.jobId, code },
					{ onSuccess: () => setCode("") },
				);
			}}
		>
			{prompt.rejected ? (
				<Banner kind="warn" title="That code was not accepted">
					{prompt.resent
						? "Apple sent a new one; enter that."
						: "Check it and enter it again."}{" "}
					{prompt.left} {prompt.left === 1 ? "try" : "tries"} left.
				</Banner>
			) : null}
			<Field
				label="Apple verification code"
				htmlFor={id}
				help="Apple sent it to your trusted device or phone. The job waits five minutes."
			>
				<Input
					id={id}
					inputMode="numeric"
					autoComplete="one-time-code"
					maxLength={6}
					value={code}
					onChange={(event) => setCode(event.target.value.replace(/\D/g, ""))}
				/>
			</Field>
			{verify.problem ? (
				<Banner kind="error" title="The code was not sent">
					{verify.problem}
				</Banner>
			) : null}
			<div>
				<Button
					type="submit"
					variant="primary"
					loading={verify.isPending}
					disabled={code.length !== 6}
				>
					Verify
				</Button>
			</div>
		</form>
	);
}

/**
 * What the running iCloud job is doing: its named steps, a bar (a percent only where Apple gives a total), the counts, where
 * it is, the last things it said, Apple's code when it asks for one, and Stop. Nothing when idle. `steps={false}` leaves the
 * steps and the bar out where the caller shows the job's own (the "Back up now" dialog).
 */
export function ICloudRunPanel({ steps = true }: { steps?: boolean }) {
	const active = useICloud().data?.active;
	const zone = useZone();
	const stop = useICloudCall((id: string) =>
		trpcClient.jobs.cancel.mutate({ id }),
	);
	const refused = useJobRefusal("icloud.sync");
	if (!active) return null;
	const named = namedSteps(active, zone);
	const counts = countWords(active);
	const where = active.progress?.where;
	return (
		<div className="stack-12" data-testid="bk-icloud-run">
			<div className="row between wrap-f g8">
				<span role="status" aria-live="polite">
					{caption(named, active.kind)}
				</span>
				{refused ? null : (
					<Button
						size="sm"
						icon="stop"
						loading={stop.isPending}
						onClick={() => stop.mutate(active.jobId)}
					>
						Stop
					</Button>
				)}
			</div>
			{refused ? <FullAccessOnly>{refused}</FullAccessOnly> : null}
			{steps && named.length > 0 ? (
				<StepList steps={named} label="Steps" />
			) : null}
			{steps ? (
				<Progress
					value={active.percent ?? 0}
					max={100}
					indeterminate={active.percent === null}
					ariaLabel="Progress of the copy"
					thin
					{...(active.percent !== null
						? { right: `${Math.round(active.percent)}%` }
						: {})}
				/>
			) : null}
			{counts || where ? (
				<div className="bk-ic-counts">
					{counts ? <span>{counts}</span> : null}
					{where ? (
						<span className="bk-ic-where">
							Now at <b title={where}>{where}</b>
						</span>
					) : null}
				</div>
			) : null}
			<CodePrompt active={active} />
			{active.lines.length > 0 ? (
				<ul className="bk-ic-lines mono" aria-label="Last messages">
					{active.lines.map((line, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: lines repeat; they are replaced as a whole
						<li key={i}>{line}</li>
					))}
				</ul>
			) : null}
		</div>
	);
}
