import { History } from "lucide-react";
import { useState } from "react";
import { useApp } from "../context.ts";
import { Hex, Ver } from "./common.tsx";
import { Button } from "./ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog.tsx";
import { VerifyStatus } from "./Verify.tsx";

/** The versions recorded for a label, inline, with a dialog listing each one. */
export function LabelVersions({ label }: { label: string }) {
	const { deployments, session } = useApp();
	const [open, setOpen] = useState(false);
	const versions = deployments.filter((d) => d.label === label).sort((a, b) => b.version - a.version);
	if (!versions.length) {
		return <p className="text-xs text-muted-foreground">Nothing recorded as <b>{label}</b> on {session.chain.name} yet.</p>;
	}
	return (
		<div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
			<span>Recorded:</span>
			{[...versions].reverse().map((d) => <Ver key={d.version} n={d.version} />)}
			<Button type="button" variant="link" size="xs" className="h-auto p-0 text-xs" onClick={() => setOpen(true)}>
				<History /> history
			</Button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent className="sm:max-w-2xl">
					<DialogHeader>
						<DialogTitle className="flex items-center gap-2"><History className="size-4" /> {label} on {session.chain.name}</DialogTitle>
						<DialogDescription>{versions.length} version{versions.length === 1 ? "" : "s"}, newest first</DialogDescription>
					</DialogHeader>
					<div className="max-h-[60vh] overflow-auto">
						<table className="w-full text-sm">
							<thead className="text-left text-xs text-muted-foreground">
								<tr>{["", "Address", "Contract", "Deployed", "Verified"].map((t) => <th key={t} className="px-2 py-1.5 font-medium">{t}</th>)}</tr>
							</thead>
							<tbody>
								{versions.map((d) => (
									<tr key={d.version} className="border-t align-top">
										<td className="px-2 py-2"><Ver n={d.version} /></td>
										<td className="px-2 py-2"><Hex value={d.address} short /></td>
										<td className="px-2 py-2 font-mono text-xs" title={d.artifact}>{d.artifact.split(":").at(-1)}</td>
										<td className="px-2 py-2 text-xs whitespace-nowrap" title={`block ${d.block}${d.deployer ? ` · by ${d.deployer}` : ""}${d.adopted ? " · adopted" : ""}${d.imported ? " · imported" : ""}`}>{d.timestamp ? new Date(d.timestamp).toLocaleString() : "unknown"}</td>
										<td className="px-2 py-2"><VerifyStatus d={d} /></td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				</DialogContent>
			</Dialog>
		</div>
	);
}
