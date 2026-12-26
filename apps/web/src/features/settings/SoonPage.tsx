import { isPlainClick, useGo } from "@/components/shell/nav";
import { SettingsHead } from "./SettingsHead";
import { SETTINGS_SECTIONS, type SectionId } from "./sections";
import "./settings.css";

/**
 * A page of Settings that is not built yet (`soon` in `sections.ts`): its title, the line "Under construction, coming
 * soon" and, where part of it is found elsewhere today, where. Nothing to operate.
 */
export function SoonPage({ id }: { id: SectionId }) {
	const go = useGo();
	const note = SETTINGS_SECTIONS.find((s) => s.id === id)?.soon;
	return (
		<div className="set">
			<SettingsHead current={id} />
			{note ? (
				<p className="set-soon">
					{note.before}
					<a
						href={note.href}
						onClick={(event) => {
							if (event.defaultPrevented || !isPlainClick(event)) return;
							event.preventDefault();
							go(note.href);
						}}
					>
						{note.link}
					</a>
					{note.after}
				</p>
			) : null}
		</div>
	);
}
