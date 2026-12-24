import { dayOf, type MemoryGithubStatus } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Input, Switch } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { memoryKeys, useGithubStatus } from "./queries";
import { Group } from "./SettingsGroup";
import { visible } from "./safe-text";
import { clockText, dayMonth, weekday } from "./timeline-model";

// Pull requests asked from GitHub: the switch, one key for each account, and how asking went. A key goes one way: the
// screen never gets it back.

type Key = MemoryGithubStatus["keys"][number];
type Repo = MemoryGithubStatus["repos"][number];

const isoDay = (at: number) => dayOf(at, 0);
const longDay = (at: number) =>
	`${weekday(isoDay(at))} ${dayMonth(isoDay(at))}`;
const askedText = (at: number) =>
	isoDay(at) === isoDay(Date.now())
		? `Asked today ${clockText(at)}.`
		: `Last asked ${longDay(at)}.`;

const PROBLEM = {
	"no-key": "No key for it. As your computers saw it.",
	"no-access": "The key cannot read this repository. As your computers saw it.",
	refused: "GitHub did not accept the key. As your computers saw it.",
	limited: "GitHub asks neod to wait. It asks again later.",
	unreachable: "GitHub could not be reached. neod asks again later.",
} as const;

function repoText(repo: Repo): string {
	const { problem, checkedAt, via } = repo;
	// what was fetched before keeps its date
	if (problem === "refused" && checkedAt) return askedText(checkedAt);
	if (problem) return PROBLEM[problem];
	if (!checkedAt) return "Not asked yet.";
	const token =
		via === "stack"
			? `Token of the stack ${visible(repo.stack ?? "")}, used for this repository only.`
			: "Your key.";
	return `${token} ${askedText(checkedAt)}`;
}

const Row = ({
	title,
	desc,
	children,
}: {
	title: string;
	desc: string;
	children?: React.ReactNode;
}) => (
	<div className="switch-row">
		<div className="min0">
			<div className="t">{title}</div>
			<div className="d">{desc}</div>
		</div>
		{children}
	</div>
);

function KeyField({
	owner,
	label,
	save,
}: {
	owner: string;
	label: string;
	save: (owner: string, key: string) => Promise<boolean>;
}) {
	const [key, setKey] = useState("");
	return (
		<form
			className="switch-row mm-pick"
			onSubmit={async (event) => {
				event.preventDefault();
				if (key && (await save(owner, key.trim()))) setKey("");
			}}
		>
			<div className="min0">
				<div className="t">{label}</div>
				<div className="d">
					A fine-grained token with one permission, “Pull requests: read”, for
					the repositories you pick. One key for each GitHub account or
					organisation.
				</div>
			</div>
			<div className="mm-keyrow">
				<Input
					type="password"
					autoComplete="off"
					aria-label="GitHub key"
					placeholder="github_pat_…"
					value={key}
					onChange={(event) => setKey(event.target.value)}
				/>
				<Button size="sm" type="submit" disabled={!key}>
					Save
				</Button>
			</div>
		</form>
	);
}

export function GithubCard() {
	const status = useGithubStatus().data;
	const queryClient = useQueryClient();
	const toast = useToast();
	if (!status) return null;

	const done = () =>
		void queryClient.invalidateQueries({ queryKey: memoryKeys.all });
	const call = async (what: () => Promise<unknown>) => {
		try {
			await what();
			return true;
		} catch (cause) {
			toast(errorText(cause), { kind: "error" });
			return false;
		} finally {
			done();
		}
	};
	const save = (owner: string, key: string) =>
		call(() => trpcClient.memory.github.setKey.mutate({ owner, key }));

	// accounts that have repositories and no key, unless a stack's token does for all of them
	const has = new Set(status.keys.map((k) => k.owner));
	const wanting = [
		...new Map(
			status.repos
				.filter((r) => r.via !== "stack")
				.map((r) => {
					const owner = r.repository.split("/")[0] as string;
					return [owner.toLowerCase(), owner] as const;
				}),
		),
	].filter(([owner]) => !has.has(owner));

	const added = (key: Key) =>
		`Ends in ${visible(key.endsIn)}. Added ${dayMonth(isoDay(key.addedAt))}.`;

	return (
		<Group
			title="GitHub"
			action={
				status.on && status.repos.length > 0 ? (
					<Button
						size="sm"
						onClick={() =>
							void call(() => trpcClient.memory.github.checkNow.mutate())
						}
					>
						Check now
					</Button>
				) : undefined
			}
		>
			<Switch
				label="Ask GitHub about pull requests"
				desc="For the GitHub repositories of projects you answered Yes: titles, and whether they are open, merged or closed. Every 30 minutes at most."
				checked={status.on}
				onChange={(event) => {
					const on = event.target.checked;
					void call(() => trpcClient.memory.github.setOn.mutate({ on }));
				}}
			/>
			{status.keys.map((key) =>
				key.refusedSince !== undefined ? (
					<div key={key.owner}>
						<div className="mm-gap">
							<Banner
								kind="warn"
								title={`GitHub has not accepted your key since ${longDay(key.refusedSince)}`}
							>
								It has expired or was removed. Pull requests show as your
								computers saw them, and what was fetched before keeps its date.
							</Banner>
						</div>
						<KeyField
							owner={key.owner}
							label={`A new key for ${visible(key.owner)}`}
							save={save}
						/>
					</div>
				) : (
					<Row
						key={key.owner}
						title={`Key for ${visible(key.owner)}`}
						desc={added(key)}
					>
						<Button
							size="sm"
							onClick={() =>
								void call(() =>
									trpcClient.memory.github.removeKey.mutate({
										owner: key.owner,
									}),
								)
							}
						>
							Remove
						</Button>
					</Row>
				),
			)}
			{status.on
				? wanting.map(([owner, name]) => (
						<KeyField
							key={owner}
							owner={name}
							label={
								wanting.length > 1 ? `GitHub key for ${name}` : "GitHub key"
							}
							save={save}
						/>
					))
				: null}
			{status.on && status.keys.length === 0 && wanting.length > 0 ? (
				<Row
					title="No key yet"
					desc="Pull requests show as your computers saw them."
				/>
			) : null}
			{status.on
				? status.repos.map((repo) => (
						<Row
							key={repo.repository}
							title={visible(repo.repository)}
							desc={repoText(repo)}
						/>
					))
				: null}
		</Group>
	);
}
