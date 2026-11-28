// Light/dark: follows the OS until the user picks one (saved per browser).

import { useSyncExternalStore } from "react";
import { storage } from "./storage.ts";

export type Theme = "light" | "dark";

const media = matchMedia("(prefers-color-scheme: dark)");
const listeners = new Set<() => void>();

const systemTheme = (): Theme => (media.matches ? "dark" : "light");
export const currentTheme = (): Theme => storage.get<Theme>("theme") ?? systemTheme();

export function applyTheme() {
	document.documentElement.classList.toggle("dark", currentTheme() === "dark");
	listeners.forEach((fn) => fn());
}

/** Pick a theme; picking the OS's own theme goes back to following the OS. */
export function setTheme(t: Theme) {
	storage.set("theme", t === systemTheme() ? undefined : t);
	applyTheme();
}

media.addEventListener("change", applyTheme);

export function useTheme(): Theme {
	return useSyncExternalStore(
		(fn) => {
			listeners.add(fn);
			return () => void listeners.delete(fn);
		},
		currentTheme,
	);
}
