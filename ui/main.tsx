// styles.css is compiled by the server (src/ui-css.ts) and served as /main.css
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { TooltipProvider } from "./components/ui/tooltip.tsx";

// follow the OS light/dark setting
const dark = matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () => document.documentElement.classList.toggle("dark", dark.matches);
dark.addEventListener("change", applyTheme);
applyTheme();

createRoot(document.getElementById("app")!).render(
	<StrictMode>
		<TooltipProvider delayDuration={300}>
			<App />
		</TooltipProvider>
	</StrictMode>,
);
