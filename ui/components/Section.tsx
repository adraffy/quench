import { cn } from "../lib/utils.ts";

/** A bordered section whose title sits centered on the top border (a fieldset legend). */
export function Section({ title, icon, className, children }: { title: React.ReactNode; icon?: React.ReactNode; className?: string; children: React.ReactNode }) {
	return (
		<fieldset className={cn("min-w-0 rounded-xl border bg-card px-4 pt-1 pb-5 shadow-xs sm:px-6", className)}>
			<legend className="mx-auto flex items-center gap-1.5 px-2 text-sm font-semibold [&_svg]:size-4 [&_svg]:text-muted-foreground">
				{icon}
				{title}
			</legend>
			{children}
		</fieldset>
	);
}
