import { cn } from "../lib/utils.ts";

/** A bordered section whose title sits centered on the top border (a fieldset legend). */
export function Section({ title, icon, className, children }: { title: React.ReactNode; icon?: React.ReactNode; className?: string; children: React.ReactNode }) {
	return (
		// the same padding on every side; children can bleed to the edges with -mx-5 (see SectionDivider)
		<fieldset className={cn("min-w-0 rounded-xl border bg-card px-5 pt-3 pb-5 shadow-xs", className)}>
			<legend className="mx-auto flex items-center gap-1.5 px-2 text-sm font-semibold [&_svg]:size-4 [&_svg]:text-muted-foreground">
				{icon}
				{title}
			</legend>
			{children}
		</fieldset>
	);
}

/** A divider that runs to the section's edges; with a title, centered on the line like the section's own. */
export function SectionDivider({ title }: { title?: React.ReactNode } = {}) {
	if (!title) return <div role="separator" className="-mx-5 border-t" />;
	return (
		<div role="separator" className="-mx-5 flex items-center gap-2 text-sm font-semibold">
			<span className="h-px flex-1 bg-border" />
			<span className="px-1">{title}</span>
			<span className="h-px flex-1 bg-border" />
		</div>
	);
}
