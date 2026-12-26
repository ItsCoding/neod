import { useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { useMovedOn } from "@/lib/use-following";
import { useKeepMounted } from "@/lib/window";
import { useAssistantSettings } from "../queries";
import { useSettingsSave } from "./data";
import { rulesProblem, SETTINGS_LIMITS } from "./logic";

// House rules: one text the Assistant reads at the start of every chat. The draft is kept until it is saved or reverted; the
// text is dirty only when it differs from what the server has.

export function RulesPane() {
	const settings = useAssistantSettings();
	const save = useSettingsSave();
	// null: the draft is the saved text (nothing typed yet). Once typed, the draft is what the owner sees until save or revert.
	const [draft, setDraft] = useState<string | null>(null);
	const [failure, setFailure] = useState<string | null>(null);

	const shown = draft ?? settings.houseRules;
	const dirty = draft !== null && draft !== settings.houseRules;
	const moved = useMovedOn(settings.houseRules, draft !== null);
	useKeepMounted(dirty);
	const problem = rulesProblem(shown);
	const counter = `${shown.length.toLocaleString("en-US")} / ${SETTINGS_LIMITS.houseRulesChars.toLocaleString("en-US")} characters`;

	const doSave = async () => {
		if (!dirty || problem) return;
		setFailure(null);
		try {
			await save.mutateAsync({ houseRules: shown });
			setDraft((now) => (now === shown ? null : now));
			moved.saved(shown);
		} catch (cause) {
			setFailure(
				cause instanceof Error ? cause.message : "The rules were not saved.",
			);
		}
	};

	return (
		<div className="asst-pane">
			<div className="asst-pane-scroll scroll-thin">
				<div className="asst-pane-col">
					<div className="asst-pane-card">
						<div className="asst-pane-ch">
							Rules for every chat
							<span className="grow" />
							<span className={`asst-pane-state${dirty ? " is-dirty" : ""}`}>
								{dirty ? "Unsaved changes" : "Saved"}
							</span>
						</div>
						<textarea
							className="asst-pane-in asst-pane-ta asst-pane-rules"
							aria-label="House rules"
							spellCheck={false}
							placeholder="For example: The keyboard layout is German. Name machines in lowercase."
							value={shown}
							onChange={(event) => setDraft(event.target.value)}
							onKeyDown={(event) => {
								if (
									(event.metaKey || event.ctrlKey) &&
									event.key.toLowerCase() === "s"
								) {
									event.preventDefault();
									void doSave();
								}
							}}
						/>
						<ChangedMeanwhile
							show={moved.movedOn && dirty && !save.isPending}
							onLoad={() => setDraft(null)}
						/>
						<div className="asst-pane-foot">
							<span className={`asst-pane-counter${problem ? " is-over" : ""}`}>
								{counter}
							</span>
							<span className="grow" />
							<Button
								size="sm"
								variant="secondary"
								icon="undo"
								disabled={!dirty}
								onClick={() => {
									setDraft(null);
									setFailure(null);
								}}
							>
								Discard
							</Button>
							<Button
								size="sm"
								variant="primary"
								disabled={!dirty || problem !== null || save.isPending}
								onClick={() => void doSave()}
							>
								Save
							</Button>
						</div>
						{problem ? <p className="asst-pane-err">{problem}</p> : null}
						{failure ? (
							<p className="asst-pane-err" role="alert">
								{failure}
							</p>
						) : null}
					</div>
					<div className="asst-pane-note">
						<Icon name="lock" size="sm" />
						<div>
							This text is added to <b>every chat</b>, before your first
							message. It cannot override the always-ask list: deleting a
							machine or its disks, deleting a snapshot and revealing or
							exporting secrets always ask, in every autonomy level.
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}
