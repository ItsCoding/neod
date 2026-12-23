import {
	type ComposeCheck,
	STACK_TEMPLATES,
	type StackTemplate,
} from "@neo/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, RadioCards } from "@/components/ui/fields";
import { Tile } from "@/components/ui/table";
import { useDockerFeatures } from "@/features/docker/queries";
import {
	ComposeEditor,
	type EditorHandle,
	ProblemList,
} from "@/features/docker/stack/ComposeEditor";
import { messageOf } from "@/features/docker/useStacks";
import {
	composeFileIn,
	DirectoryPicker,
	useDirListing,
} from "@/features/docker/wizard/DirectoryPicker";
import { GitPanel } from "@/features/docker/wizard/GitPanel";
import type { WizardSource, WizardState } from "@/features/docker/wizard/state";
import { TemplatePicker } from "@/features/docker/wizard/TemplatePicker";
import {
	type EditorIssue,
	formatCompose,
	syntaxIssues,
} from "@/features/docker/yaml-tools";

/** Editor issues for a compose text: YAML syntax locally, plus the server's findings that carry a line. */
export function issuesOf(
	text: string,
	check: ComposeCheck | null,
): EditorIssue[] {
	const local = syntaxIssues(text);
	if (local.length) return local;
	return (check?.issues ?? [])
		.filter((i) => i.line !== null)
		.map((i) => ({
			line: i.line as number,
			level: i.severity === "error" ? ("error" as const) : ("warn" as const),
			message: i.message,
		}));
}

function InlinePanel({
	s,
	patch,
	check,
}: {
	s: WizardState;
	patch: (p: Partial<WizardState>) => void;
	check: ComposeCheck | null;
}) {
	const editor = useRef<EditorHandle>(null);
	const issues = useMemo(() => issuesOf(s.text, check), [s.text, check]);
	const vars = [
		...new Set(
			(check?.variables ?? []).filter((v) => !v.hasDefault).map((v) => v.name),
		),
	];
	// A name the template put in is replaced by the next template's; a name the owner typed stays.
	const pick = (template: StackTemplate) => {
		const previous = STACK_TEMPLATES.find((t) => t.compose === s.text);
		const ownName =
			s.touchedName || (s.name !== "" && s.name !== previous?.suggestedName);
		patch({
			text: template.compose,
			...(ownName ? {} : { name: template.suggestedName }),
		});
	};
	return (
		<div className="dkr-ed-wrap">
			<TemplatePicker text={s.text} onPick={pick} />
			<div className="dkr-ed-bar">
				<div className="dkr-ed-title">
					<Icon name="file-text" size="sm" />
					<b>compose.yaml</b>
					<span className="dim">stored in /srv/stacks/&lt;name&gt;</span>
				</div>
				<div className="dkr-ed-tools">
					<Button
						size="sm"
						variant="ghost"
						icon="list"
						onClick={() => patch({ text: formatCompose(s.text) })}
					>
						Format
					</Button>
				</div>
			</div>
			<ComposeEditor
				value={s.text}
				onChange={(text) => patch({ text })}
				issues={issues}
				height={380}
				handle={editor}
			/>
			<ProblemList
				issues={issues}
				lineCount={s.text.split("\n").length}
				onGoto={(line) => editor.current?.goto(line)}
			/>
			{vars.length ? (
				<p className="help mt8">
					<Icon name="info" size="sm" /> Variables used in the file:{" "}
					{vars.map((v) => (
						<code key={v} className="m">
							{v}{" "}
						</code>
					))}
					. You set their values in step 3 (secrets are encrypted).
				</p>
			) : null}
		</div>
	);
}

function DirPanel({
	s,
	patch,
	check,
	checkError,
}: {
	s: WizardState;
	patch: (p: Partial<WizardState>) => void;
	check: ComposeCheck | null;
	checkError: string | null;
}) {
	const [picking, setPicking] = useState(false);
	const listing = useDirListing(s.dir);
	const found = composeFileIn(listing.data);
	const problem = s.dir
		? listing.isError
			? messageOf(listing.error, `${s.dir} cannot be read on this host.`)
			: listing.data && !found
				? `No docker-compose.yml or compose.yaml found in ${s.dir}.`
				: null
		: null;
	// Keep the compose file name of the listing in the wizard state (the step is complete only with one).
	// biome-ignore lint/correctness/useExhaustiveDependencies: patch changes every render; the listing is the trigger
	useEffect(() => {
		if (s.composeFile !== found && (listing.data || !s.dir))
			patch({ composeFile: found });
	}, [found, listing.data, s.dir]);
	return (
		<div className="stack-16">
			<Field
				label="Directory"
				htmlFor="dir"
				error={problem ?? undefined}
				help="neod reads the compose file from this folder on every deploy. The files stay yours; neod only adds settings around it."
			>
				<div className="input-group">
					<span className="pre bare">
						<Icon name="folder" size="sm" />
					</span>
					<input
						id="dir"
						className={`control mono${problem ? " is-invalid" : ""}`}
						value={s.dir}
						placeholder="/srv/stacks/my-project"
						autoComplete="off"
						spellCheck={false}
						onChange={(e) => patch({ dir: e.target.value, composeFile: null })}
					/>
					<button
						type="button"
						className="btn"
						onClick={() => setPicking(true)}
					>
						<Icon name="folder" size="sm" />
						Browse…
					</button>
				</div>
			</Field>
			{found ? (
				<div className="card dkr-detect">
					<div className="card-h">
						<div className="min0">
							<div className="card-title">
								<Icon name="check-circle" size="sm" /> {found} detected
							</div>
							<div className="card-sub">
								{check
									? `${check.services.length} service${check.services.length === 1 ? "" : "s"}`
									: "reading the file…"}
							</div>
						</div>
						{check ? (
							<Badge kind={check.ok ? "running" : "error"} dot>
								{check.ok ? "Valid" : "Has errors"}
							</Badge>
						) : null}
					</div>
					{check ? (
						<div className="list">
							{check.services.map((svc) => (
								<div key={svc.name} className="lrow">
									<Tile icon="container" />
									<div className="name-2">
										<b>{svc.name}</b>
										<span className="mono">{svc.image ?? "built locally"}</span>
									</div>
								</div>
							))}
						</div>
					) : null}
				</div>
			) : null}
			{checkError ? <p className="err">{checkError}</p> : null}
			{picking ? (
				<DirectoryPicker
					open
					onOpenChange={setPicking}
					start={s.dir || "/srv/stacks"}
					onPick={(dir) =>
						patch({ dir, composeFile: null, touchedName: s.touchedName })
					}
				/>
			) : null}
		</div>
	);
}

const OPTIONS = [
	{
		value: "inline",
		title: "Compose file",
		desc: "Write or paste the YAML. neod stores and versions it.",
		icon: "file-text" as const,
	},
	{
		value: "dir",
		title: "Directory on host",
		desc: "A compose project that already lives on this machine or the NAS.",
		icon: "folder" as const,
	},
	{
		value: "git",
		title: "Git repository",
		desc: "Deploy from a repo and redeploy when you push.",
		icon: "git" as const,
	},
];

/** Step 1: where the stack comes from. */
export function StepSource({
	s,
	patch,
	check,
	checkError,
	onKeyAsked,
}: {
	s: WizardState;
	patch: (p: Partial<WizardState>) => void;
	check: ComposeCheck | null;
	checkError: string | null;
	onKeyAsked: (draftId: string) => void;
}) {
	const features = useDockerFeatures();
	return (
		<>
			<div className="dkr-sec">
				<h2>Where does the stack come from?</h2>
				<p className="dkr-sec-d">
					Pick one. A stack keeps its source: to move from a file to git, create
					a new stack from the repository.
				</p>
			</div>
			<RadioCards
				name="src"
				value={s.src}
				onValueChange={(v) => patch({ src: v as WizardSource })}
				options={OPTIONS.filter((o) => o.value !== "git" || features.git)}
			/>
			<div className="dkr-panel">
				{s.src === "inline" ? (
					<InlinePanel s={s} patch={patch} check={check} />
				) : s.src === "dir" ? (
					<DirPanel s={s} patch={patch} check={check} checkError={checkError} />
				) : (
					<GitPanel
						git={s.git}
						onChange={(g) => patch({ git: { ...s.git, ...g } })}
						onKeyAsked={onKeyAsked}
					/>
				)}
			</div>
		</>
	);
}
