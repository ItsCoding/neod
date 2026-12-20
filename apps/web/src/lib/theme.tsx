import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useState,
	useSyncExternalStore,
} from "react";

/** What the owner picked: Auto follows the system; Dark and Light stay as chosen (native UI spec 11). */
export type ThemeChoice = "auto" | "dark" | "light";
/** The theme that is applied (`data-theme` on <html>). */
export type Theme = "dark" | "light";

const STORAGE_KEY = "neo-theme";
/** The page background of each theme (`--bg` of styles/tokens.css): what the `theme-color` tags show. */
const PAGE_COLOR: Record<Theme, string> = {
	dark: "#000000",
	light: "#fafafa",
};
const LIGHT_QUERY = "(prefers-color-scheme: light)";

/**
 * Written with every stored choice. The first provider (before Auto existed) wrote the applied theme on every mount, so a stored
 * "dark" without this marker is the old default and nobody's choice: it becomes Auto, once. `public/theme-boot.js` reads the
 * same two keys before the first paint.
 */
const MIGRATED_KEY = "neo-theme:v2";

/** Nothing stored, "auto", an unknown value or unreadable storage is Auto; so is a "dark" of the old provider. */
function readStoredChoice(): ThemeChoice {
	try {
		const stored = localStorage.getItem(STORAGE_KEY);
		if (stored === "dark" && localStorage.getItem(MIGRATED_KEY) === null)
			return "auto";
		return stored === "light" || stored === "dark" ? stored : "auto";
	} catch {
		return "auto";
	}
}

/** The system's preference; dark where the browser cannot say. */
function useSystemTheme(): Theme {
	return useSyncExternalStore(
		(onChange) => {
			const mq = window.matchMedia?.(LIGHT_QUERY);
			mq?.addEventListener("change", onChange);
			return () => mq?.removeEventListener("change", onChange);
		},
		() => (window.matchMedia?.(LIGHT_QUERY).matches ? "light" : "dark"),
		() => "dark",
	);
}

type ThemeContextValue = {
	choice: ThemeChoice;
	/** The applied theme: the choice, or the system's while the choice is Auto. */
	theme: Theme;
	setChoice: (choice: ThemeChoice) => void;
	/** An explicit choice (Dark or Light). */
	setTheme: (theme: Theme) => void;
	/** The opposite of the applied theme, as an explicit choice. */
	toggle: () => void;
};

const ThemeContext = createContext<ThemeContextValue | null>(null);

/**
 * The one theme state of the app. Auto by default (the system's light or dark, live); an explicit choice is persisted and
 * stays whatever the system says. The applied theme is mirrored to `data-theme` on <html>.
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
	const [choice, setChoice] = useState<ThemeChoice>(readStoredChoice);
	const system = useSystemTheme();
	const theme: Theme = choice === "auto" ? system : choice;

	useEffect(() => {
		document.documentElement.dataset.theme = theme;
	}, [theme]);

	// The browser's own chrome (the status bar of the installed app) follows the page: under Auto the two media-specific tags
	// of index.html follow the system by themselves; an explicit choice sets both to the colour of the applied theme.
	useEffect(() => {
		for (const meta of document.head.querySelectorAll<HTMLMetaElement>(
			'meta[name="theme-color"]',
		)) {
			// Remember what the page shipped with, to give it back under Auto.
			meta.dataset.auto ??= meta.content;
			meta.content = choice === "auto" ? meta.dataset.auto : PAGE_COLOR[theme];
		}
	}, [choice, theme]);

	useEffect(() => {
		try {
			localStorage.setItem(STORAGE_KEY, choice);
			localStorage.setItem(MIGRATED_KEY, "1");
		} catch {
			// Storage blocked or full: the choice lasts until the page closes.
		}
	}, [choice]);

	const toggle = useCallback(() => {
		setChoice(theme === "dark" ? "light" : "dark");
	}, [theme]);

	const value = useMemo(
		() => ({ choice, theme, setChoice, setTheme: setChoice, toggle }),
		[choice, theme, toggle],
	);
	return <ThemeContext value={value}>{children}</ThemeContext>;
}

export function useTheme() {
	const value = useContext(ThemeContext);
	if (!value) throw new Error("useTheme needs a <ThemeProvider>");
	return value;
}
