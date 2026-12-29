import { Icon } from "@/components/icons";
import { Card } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/fields";
import { Kv } from "@/components/ui/kv";
import { PlaceField } from "@/features/docker/data/PlaceField";
import { TagEditor } from "@/features/docker/TagEditor";
import type { WizardState } from "@/features/docker/wizard/state";
import { nameError } from "@/features/docker/wizard/validate";

/** Step 2: name (the compose project name), tags and a note. */
export function StepDetails({
	s,
	patch,
	existing,
	allTags,
	suggestion,
	conflict,
}: {
	s: WizardState;
	patch: (p: Partial<WizardState>) => void;
	existing: string[];
	allTags: string[];
	/** Name proposed from the source (directory name, repository name, first service). */
	suggestion: string;
	/** Server message when `stacks.create` refused the name (CONFLICT), shown on the field. */
	conflict?: string | null;
}) {
	const problem = nameError(s.name, existing) ?? conflict ?? undefined;
	const shown = s.name || "<name>";
	return (
		<>
			<div className="dkr-sec">
				<h2>Name your stack</h2>
				<p className="dkr-sec-d">
					The name becomes the compose project name, the network prefix, the
					container prefix and the default internal address.
				</p>
			</div>
			<div className="stack-16 dkr-narrow">
				<Field
					label="Stack name"
					htmlFor="stack-name"
					error={problem}
					help="Lowercase letters, digits and hyphens. It cannot be changed later: renaming would orphan the stack's volumes."
				>
					<Input
						id="stack-name"
						mono
						value={s.name}
						placeholder={suggestion || "my-stack"}
						invalid={Boolean(problem)}
						onChange={(e) =>
							patch({ name: e.target.value.toLowerCase(), touchedName: true })
						}
					/>
					{!s.name && suggestion ? (
						<button
							type="button"
							className="dkr-suggest"
							onClick={() => patch({ name: suggestion, touchedName: true })}
						>
							<Icon name="zap" size="sm" />
							Use “{suggestion}”
						</button>
					) : null}
				</Field>
				<Field label="Tags" optional htmlFor="stack-tags">
					<TagEditor
						id="stack-tags"
						tags={s.tags}
						onChange={(tags) => patch({ tags })}
						suggestions={allTags}
					/>
				</Field>
				<Field label="Description" optional htmlFor="stack-desc">
					<Input
						id="stack-desc"
						value={s.description}
						placeholder="What is this stack for?"
						maxLength={500}
						onChange={(e) => patch({ description: e.target.value })}
					/>
				</Field>
				<PlaceField
					id="stack-data-place"
					on={s.box === "local"}
					ownFolder={s.src === "inline"}
					value={s.dataPlace}
					onChange={(dataPlace) => patch({ dataPlace })}
				/>
				<Card>
					<Kv
						compact
						items={[
							{
								k: "Project directory",
								value: s.src === "dir" ? s.dir : `/srv/stacks/${shown}`,
								mono: true,
							},
							{ k: "Compose project", value: shown, mono: true },
							{ k: "Default network", value: `${shown}_default`, mono: true },
						]}
					/>
				</Card>
			</div>
		</>
	);
}
