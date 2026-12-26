import { formatCodeBlock, isLangSupported } from "@platejs/code-block";
import { common } from "lowlight";
import { BracesIcon, Check, CheckIcon, CopyIcon } from "lucide-react";
import { NodeApi, type TCodeBlockElement, type TCodeSyntaxLeaf } from "platejs";
import {
	PlateElement,
	type PlateElementProps,
	PlateLeaf,
	type PlateLeafProps,
	useEditorRef,
	useElement,
	useReadOnly,
} from "platejs/react";
import * as React from "react";
import { Button } from "@/features/notes/editor/ui/button";
import {
	Command,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
} from "@/features/notes/editor/ui/command";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/features/notes/editor/ui/popover";
import { clipboardWritten } from "@/lib/copied-pictures";
import { cn } from "@/lib/utils";
import { useInNotes, usePages } from "../../mentions/scope";
import { ToTerminal } from "../../to-terminal/ToTerminal";
import { useNoteEditorEnv } from "../context";
import { DIAGRAM_LANG } from "../drawn-transforms";
import { DiagramElement } from "./diagram-node";

type CodeBlockElementProps = PlateElementProps<TCodeBlockElement> & {
	showLanguageLabel?: boolean;
};

const allCodeBlockLanguages: { label: string; value: string }[] = [
	{ label: "Auto", value: "auto" },
	{ label: "Plain Text", value: "plaintext" },
	{ label: "ABAP", value: "abap" },
	{ label: "Agda", value: "agda" },
	{ label: "Arduino", value: "arduino" },
	{ label: "ASCII Art", value: "ascii" },
	{ label: "Assembly", value: "x86asm" },
	{ label: "Bash", value: "bash" },
	{ label: "BASIC", value: "basic" },
	{ label: "BNF", value: "bnf" },
	{ label: "C", value: "c" },
	{ label: "C#", value: "csharp" },
	{ label: "C++", value: "cpp" },
	{ label: "Clojure", value: "clojure" },
	{ label: "CoffeeScript", value: "coffeescript" },
	{ label: "Coq", value: "coq" },
	{ label: "CSS", value: "css" },
	{ label: "Dart", value: "dart" },
	{ label: "Dhall", value: "dhall" },
	{ label: "Diff", value: "diff" },
	{ label: "Docker", value: "dockerfile" },
	{ label: "EBNF", value: "ebnf" },
	{ label: "Elixir", value: "elixir" },
	{ label: "Elm", value: "elm" },
	{ label: "Erlang", value: "erlang" },
	{ label: "F#", value: "fsharp" },
	{ label: "Flow", value: "flow" },
	{ label: "Fortran", value: "fortran" },
	{ label: "Gherkin", value: "gherkin" },
	{ label: "GLSL", value: "glsl" },
	{ label: "Go", value: "go" },
	{ label: "GraphQL", value: "graphql" },
	{ label: "Groovy", value: "groovy" },
	{ label: "Haskell", value: "haskell" },
	{ label: "HCL", value: "hcl" },
	{ label: "HTML", value: "html" },
	{ label: "Idris", value: "idris" },
	{ label: "Java", value: "java" },
	{ label: "JavaScript", value: "javascript" },
	{ label: "JSON", value: "json" },
	{ label: "Julia", value: "julia" },
	{ label: "Kotlin", value: "kotlin" },
	{ label: "LaTeX", value: "latex" },
	{ label: "Less", value: "less" },
	{ label: "Lisp", value: "lisp" },
	{ label: "LiveScript", value: "livescript" },
	{ label: "LLVM IR", value: "llvm" },
	{ label: "Lua", value: "lua" },
	{ label: "Makefile", value: "makefile" },
	{ label: "Markdown", value: "markdown" },
	{ label: "Markup", value: "markup" },
	{ label: "MATLAB", value: "matlab" },
	{ label: "Mathematica", value: "mathematica" },
	{ label: "Mermaid", value: "mermaid" },
	{ label: "Nix", value: "nix" },
	{ label: "Notion Formula", value: "notion" },
	{ label: "Objective-C", value: "objectivec" },
	{ label: "OCaml", value: "ocaml" },
	{ label: "Pascal", value: "pascal" },
	{ label: "Perl", value: "perl" },
	{ label: "PHP", value: "php" },
	{ label: "PowerShell", value: "powershell" },
	{ label: "Prolog", value: "prolog" },
	{ label: "Protocol Buffers", value: "protobuf" },
	{ label: "PureScript", value: "purescript" },
	{ label: "Python", value: "python" },
	{ label: "R", value: "r" },
	{ label: "Racket", value: "racket" },
	{ label: "Reason", value: "reasonml" },
	{ label: "Ruby", value: "ruby" },
	{ label: "Rust", value: "rust" },
	{ label: "Sass", value: "scss" },
	{ label: "Scala", value: "scala" },
	{ label: "Scheme", value: "scheme" },
	{ label: "SCSS", value: "scss" },
	{ label: "Shell", value: "shell" },
	{ label: "Smalltalk", value: "smalltalk" },
	{ label: "Solidity", value: "solidity" },
	{ label: "SQL", value: "sql" },
	{ label: "Swift", value: "swift" },
	{ label: "TOML", value: "toml" },
	{ label: "TypeScript", value: "typescript" },
	{ label: "VB.Net", value: "vbnet" },
	{ label: "Verilog", value: "verilog" },
	{ label: "VHDL", value: "vhdl" },
	{ label: "Visual Basic", value: "vbnet" },
	{ label: "WebAssembly", value: "wasm" },
	{ label: "XML", value: "xml" },
	{ label: "YAML", value: "yaml" },
];

// Only the languages the highlighter knows (lowlight's common set keeps the editor chunk small).
const codeBlockLanguages = allCodeBlockLanguages.filter(
	({ value }) =>
		value === "auto" ||
		value === "plaintext" ||
		value === DIAGRAM_LANG ||
		value in common,
);

function getCodeBlockLanguageLabel(lang?: string | null) {
	const value = lang?.trim();

	if (!value) return null;

	return (
		codeBlockLanguages.find((language) => language.value === value)?.label ??
		value
	);
}

export function CodeBlockElement({
	showLanguageLabel = true,
	...props
}: CodeBlockElementProps) {
	const { editor, element } = props;

	if (element.lang === DIAGRAM_LANG)
		return (
			<DiagramElement
				{...props}
				tools={
					<>
						<CodeBlockCombobox showLanguageLabel={showLanguageLabel} />
						<CopyButton
							className="size-6"
							size="icon"
							value={() =>
								element.children.map((line) => NodeApi.string(line)).join("\n")
							}
							variant="ghost"
						/>
					</>
				}
			/>
		);

	return (
		<PlateElement className="notes-code py-1" {...props}>
			<div className="relative rounded-md bg-muted/50">
				<pre className="overflow-x-auto p-8 pr-4 font-mono text-sm leading-[normal] [tab-size:2] print:break-inside-avoid">
					<code>{props.children}</code>
				</pre>

				<div
					className="absolute top-1 right-1 z-10 flex select-none gap-0.5"
					contentEditable={false}
				>
					{isLangSupported(element.lang) && (
						<Button
							className="size-6 text-xs"
							onClick={() => formatCodeBlock(editor, { element })}
							size="icon"
							title="Format code"
							variant="ghost"
						>
							<BracesIcon className="!size-3.5 text-muted-foreground" />
						</Button>
					)}

					<CodeBlockCombobox showLanguageLabel={showLanguageLabel} />

					<TerminalButton />

					<CopyButton
						className="size-6 gap-1 text-muted-foreground text-xs"
						size="icon"
						value={() => NodeApi.string(element)}
						variant="ghost"
					/>
				</div>
			</div>
		</PlateElement>
	);
}

/** Languages whose lines are typed at a prompt, and blocks that name none. */
const PROMPT_LANGS = new Set(["", "auto", "plaintext", "bash", "shell"]);

function TerminalButton() {
	const element = useElement<TCodeBlockElement>();
	const inNotes = useInNotes();
	const { noteId } = useNoteEditorEnv();
	const pages = usePages();
	if (!inNotes || !PROMPT_LANGS.has(element.lang ?? "")) return null;
	return (
		<ToTerminal
			code={() =>
				element.children.map((line) => NodeApi.string(line)).join("\n")
			}
			noteId={noteId}
			page={(noteId && pages?.get(noteId)?.title) || "a note"}
		/>
	);
}

function CodeBlockCombobox({
	showLanguageLabel,
}: {
	showLanguageLabel: boolean;
}) {
	const [open, setOpen] = React.useState(false);
	const readOnly = useReadOnly();
	const editor = useEditorRef();
	const element = useElement<TCodeBlockElement>();
	const value = element.lang || "plaintext";
	const [searchValue, setSearchValue] = React.useState("");

	const items = React.useMemo(
		() =>
			codeBlockLanguages.filter(
				(language) =>
					!searchValue ||
					language.label.toLowerCase().includes(searchValue.toLowerCase()),
			),
		[searchValue],
	);

	if (readOnly) {
		if (!showLanguageLabel) return null;

		return <CodeBlockLanguageLabel lang={element.lang} />;
	}

	return (
		<Popover onOpenChange={setOpen} open={open}>
			<PopoverTrigger asChild>
				<Button
					aria-expanded={open}
					className="h-6 select-none justify-between gap-1 px-2 text-muted-foreground text-xs"
					role="combobox"
					size="sm"
					variant="ghost"
				>
					{getCodeBlockLanguageLabel(value) ?? "Plain Text"}
				</Button>
			</PopoverTrigger>
			<PopoverContent
				className="w-[200px] p-0"
				onCloseAutoFocus={() => setSearchValue("")}
			>
				<Command shouldFilter={false}>
					<CommandInput
						className="h-9"
						onValueChange={(value) => setSearchValue(value)}
						placeholder="Search language..."
						value={searchValue}
					/>
					<CommandEmpty>No language found.</CommandEmpty>

					<CommandList className="h-[344px] overflow-y-auto">
						<CommandGroup>
							{items.map((language) => (
								<CommandItem
									className="cursor-pointer"
									key={language.label}
									onSelect={(value) => {
										editor.tf.setNodes<TCodeBlockElement>(
											{ lang: value },
											{ at: element },
										);
										setSearchValue(value);
										setOpen(false);
									}}
									value={language.value}
								>
									<Check
										className={cn(
											value === language.value ? "opacity-100" : "opacity-0",
										)}
									/>
									{language.label}
								</CommandItem>
							))}
						</CommandGroup>
					</CommandList>
				</Command>
			</PopoverContent>
		</Popover>
	);
}

function CodeBlockLanguageLabel({ lang }: { lang?: string | null }) {
	const label = getCodeBlockLanguageLabel(lang);

	if (!label) return null;

	return (
		<span className="flex h-6 select-none items-center px-2 text-muted-foreground text-xs">
			{label}
		</span>
	);
}

export function CopyButton({
	value,
	...props
}: { value: (() => string) | string } & Omit<
	React.ComponentProps<typeof Button>,
	"value"
>) {
	const [hasCopied, setHasCopied] = React.useState(false);

	React.useEffect(() => {
		if (!hasCopied) return;
		// cleared with the block: a note may be closed within the two seconds
		const timer = setTimeout(() => setHasCopied(false), 2000);
		return () => clearTimeout(timer);
	}, [hasCopied]);

	return (
		<Button
			onClick={() => {
				clipboardWritten();
				void navigator.clipboard.writeText(
					typeof value === "function" ? value() : value,
				);
				setHasCopied(true);
			}}
			{...props}
		>
			<span className="sr-only">Copy</span>
			{hasCopied ? (
				<CheckIcon className="!size-3" />
			) : (
				<CopyIcon className="!size-3" />
			)}
		</Button>
	);
}

export function CodeLineElement(props: PlateElementProps) {
	return <PlateElement {...props} />;
}

export function CodeSyntaxLeaf(props: PlateLeafProps<TCodeSyntaxLeaf>) {
	const tokenClassName = props.leaf.className as string;

	return <PlateLeaf className={tokenClassName} {...props} />;
}
