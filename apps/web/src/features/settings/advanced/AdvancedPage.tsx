import type { EnvFileView } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { SectionHead } from "@/components/ui/page-header";
import { useToast } from "@/components/ui/toast";
import { copyText } from "@/lib/hooks";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { SettingsHead } from "../SettingsHead";
import { ResetCard } from "./ResetCard";
import { RunSetupCard } from "./RunSetupCard";
import "../settings.css";
import "./advanced.css";

type Row = EnvFileView["rows"][number];

/** The file as text, from what is shown: a value that was not given is only said to be hidden, or not to be shown. */
const textOf = ({ rows, lostAt }: EnvFileView) =>
	rows
		.map((row) => {
			if (row.hidden) return `# ${row.key} is hidden`;
			if (row.unreadable) return `# ${row.key} cannot be shown`;
			return `${row.key}=${row.saved ?? ""}`;
		})
		.concat(lostAt === null ? [] : [`# line ${lostAt} cannot be followed`])
		.join("\n")
		.concat("\n");

/** What the server runs with, where it is not what the file says. */
function runningText(row: Row): string {
	if (row.hidden) return "Changed since the start.";
	if (row.runningUnreadable) return "The running value cannot be shown.";
	return `Running: ${row.running ?? "not set"}.`;
}

function Value({ row }: { row: Row }) {
	if (row.hidden || row.unreadable)
		return (
			<span className="adv-none">
				{row.hidden ? "hidden" : "cannot be shown"}
			</span>
		);
	return row.saved ? (
		<code>{row.saved}</code>
	) : (
		<span className="adv-none">(empty)</span>
	);
}

function Rows({ view }: { view: EnvFileView }) {
	return (
		<table className="adv-env" aria-label="Entries of neo.env">
			<thead>
				<tr>
					<th scope="col">Key</th>
					<th scope="col">Value in the file</th>
				</tr>
			</thead>
			<tbody>
				{view.rows.map((row) => (
					<tr key={row.key}>
						<th scope="row">
							<code>{row.key}</code>
						</th>
						<td>
							<Value row={row} />
							{row.differs ? (
								<small>{runningText(row)} A restart applies it.</small>
							) : null}
						</td>
					</tr>
				))}
			</tbody>
		</table>
	);
}

/**
 * Settings > Advanced: the settings file of the server, `neo.env`, to read (nothing here changes it: the server decides
 * which values it gives, `settings.env.get`, and a value it does not give never reaches the browser), Reset settings and
 * Run setup again.
 */
export function AdvancedPage() {
	const toast = useToast();
	const env = useQuery({
		queryKey: ["settings", "env"],
		queryFn: () => trpcClient.settings.env.get.query(),
		retry: false,
	});
	const view = env.data;
	const copy = async () => {
		if (!view) return;
		if (await copyText(textOf(view)))
			toast("Copied", { kind: "success", sub: "Hidden values are left out." });
		else toast("Could not copy", { kind: "error" });
	};
	return (
		<div className="set">
			<SettingsHead current="advanced" />
			<div className="set-sections">
				<section aria-label="neo.env">
					<SectionHead
						title="neo.env"
						desc="The settings file neod starts with, at /etc/neo/neo.env. Read only here; values that may be secrets are not sent to the browser."
						actions={
							view ? (
								<Button size="sm" icon="copy" onClick={() => void copy()}>
									Copy
								</Button>
							) : undefined
						}
					/>
					{env.isError ? (
						<Banner kind="info" title="Not available">
							{errorText(env.error)}
						</Banner>
					) : !view ? (
						<Skeleton kind="rows" lines={4} />
					) : (
						<>
							<Rows view={view} />
							{view.lostAt === null ? null : (
								<p className="adv-note">
									{`Line ${view.lostAt} of the file cannot be followed, so no value from it is shown.`}
								</p>
							)}
							{view.others > 0 ? (
								<p className="adv-note">
									{view.others === 1
										? "1 line of the file is not an entry and is not shown."
										: `${view.others} lines of the file are not entries and are not shown.`}
								</p>
							) : null}
						</>
					)}
				</section>
				<ResetCard />
				<RunSetupCard />
			</div>
		</div>
	);
}
