// The slash menu. Based on the Plate playground template (MIT, see THIRD-PARTY-NOTICES.md); its entries are in
// menu-entries.tsx.
import type { TComboboxInputElement } from "platejs";
import type { PlateElementProps } from "platejs/react";
import { PlateElement } from "platejs/react";
import { insertDate } from "@/features/notes/editor/date-chip";
import { insertBlock } from "@/features/notes/editor/transforms";
import {
	InlineCombobox,
	InlineComboboxContent,
	InlineComboboxEmpty,
	InlineComboboxGroup,
	InlineComboboxGroupLabel,
	InlineComboboxInput,
	InlineComboboxItem,
	InlineComboboxShortcut,
} from "./inline-combobox";
import { ENTRIES } from "./menu-entries";
import "./text.css";

export function SlashInputElement(
	props: PlateElementProps<TComboboxInputElement>,
) {
	const { editor, element } = props;

	return (
		<PlateElement {...props} as="span">
			<InlineCombobox element={element} trigger="/">
				<InlineComboboxInput />
				{/* "//" and a space: today's date */}
				<InlineComboboxShortcut
					run={() => {
						insertDate(editor);
						editor.tf.focus();
					}}
					when="/ "
				/>

				<InlineComboboxContent className="nt-slash">
					<InlineComboboxEmpty>No results</InlineComboboxEmpty>

					<div className="nt-slash-groups">
						{ENTRIES.map(({ group, items }) => (
							<InlineComboboxGroup key={group}>
								<InlineComboboxGroupLabel data-slot="group-label">
									{group}
								</InlineComboboxGroupLabel>

								{items.map((entry) => (
									<InlineComboboxItem
										focusEditor={!(!entry.block && entry.dialog)}
										group={group}
										key={entry.value}
										keywords={entry.keywords}
										label={entry.label}
										onClick={() => {
											if (entry.block) {
												insertBlock(editor, entry.value, { upsert: true });
											} else entry.run(editor);
										}}
										value={entry.value}
									>
										<div className="mr-2 text-muted-foreground">
											{entry.icon}
										</div>
										<span className="truncate" data-slot="label">
											{entry.label}
										</span>
										{entry.mark ? (
											<kbd aria-hidden className="nt-slash-mark">
												{entry.mark}
											</kbd>
										) : null}
									</InlineComboboxItem>
								))}
							</InlineComboboxGroup>
						))}
					</div>
					<p className="nt-slash-foot">
						Type to filter. The marks on the right also work while typing.
					</p>
				</InlineComboboxContent>
			</InlineCombobox>

			{props.children}
		</PlateElement>
	);
}
