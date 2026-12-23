import { ChevronDown, Download } from "lucide-react";
import { Button } from "./ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu.tsx";

export type ExportItem = { label: string; note: string; icon: React.ReactNode; save(): void | Promise<void> };

/** An "Export" button with a menu of files to download: `title` says what's in them, `footer` how else to get them. */
export function ExportMenu({ title, items, footer }: { title: React.ReactNode; items: ExportItem[]; footer?: React.ReactNode }) {
	const save = async (item: ExportItem) => {
		try {
			await item.save();
		} catch (err) {
			alert((err as Error).message);
		}
	};
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button variant="outline" size="sm"><Download /> Export <ChevronDown className="opacity-60" /></Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-72">
				<DropdownMenuLabel className="text-xs font-normal text-muted-foreground">{title}</DropdownMenuLabel>
				<DropdownMenuSeparator />
				{items.map((e) => (
					<DropdownMenuItem key={e.label} onClick={() => void save(e)} className="items-start">
						<span className="mt-0.5 text-muted-foreground [&_svg]:size-4">{e.icon}</span>
						<span className="grid">
							<span>{e.label}</span>
							<span className="text-xs text-muted-foreground">{e.note}</span>
						</span>
					</DropdownMenuItem>
				))}
				{footer && (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuLabel className="text-xs font-normal text-muted-foreground">{footer}</DropdownMenuLabel>
					</>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
