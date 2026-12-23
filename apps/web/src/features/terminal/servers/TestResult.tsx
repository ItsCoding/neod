import type { SshServerTestResult } from "@neo/shared";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";

const STAGES = [
	["reach", "Reach"],
	["host-key", "Host key"],
	["auth", "Login"],
	["shell", "Shell"],
] as const;

/** What a Test found (design section 4, step 4): how far it got, and what the server has. */
export function TestResult({
	name,
	result,
}: {
	name: string;
	result: SshServerTestResult;
}) {
	const stopped = STAGES.findIndex(([stage]) => stage === result.stage);
	const passed = result.stage === "done" ? STAGES.length : stopped;
	const yesNo = (value: boolean | null) =>
		value === null ? "not known" : value ? "yes" : "no";
	return (
		<div className="srv-test">
			{result.error ? (
				<Banner kind="error" title="The test did not pass">
					{result.error}
				</Banner>
			) : (
				<Banner kind="success" title={`neod signed in to ${name}`} />
			)}
			<ul>
				{STAGES.map(([stage, title], i) => {
					const state = i < passed ? "ok" : i === passed ? "bad" : "none";
					return (
						<li key={stage} data-state={state}>
							<Icon
								name={
									state === "ok" ? "check" : state === "bad" ? "x" : "minus"
								}
								size="sm"
							/>
							<span>{title}</span>
							<span className="dim">
								{state === "ok" ? "ok" : state === "bad" ? "failed" : "not run"}
							</span>
						</li>
					);
				})}
			</ul>
			{result.ok ? (
				<dl>
					<dt>tmux</dt>
					<dd>
						{yesNo(result.tmux)}
						{result.tmux === false ? ": sessions are kept in neod" : ""}
					</dd>
					<dt>SFTP</dt>
					<dd>
						{result.sftp === false
							? `no: ${name} has no SFTP service, so its files cannot be browsed. The terminal works.`
							: yesNo(result.sftp)}
					</dd>
					<dt>System</dt>
					<dd>{result.system ?? "not known"}</dd>
				</dl>
			) : null}
		</div>
	);
}
