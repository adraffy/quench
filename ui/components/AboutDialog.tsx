// The header's (i): versions of quench and Foundry, and where this session's things are.

import { ExternalLink, Info, Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { About } from "../api.ts";
import { api } from "../api.ts";
import { useApp } from "../context.ts";
import { compilerLabel } from "../lib/format.ts";
import { CopyButton, Row } from "./common.tsx";
import { QuenchIcon } from "./QuenchIcon.tsx";
import { Button } from "./ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog.tsx";

const REPO = "https://github.com/adraffy/quench";
const FOUNDRY = "https://www.getfoundry.sh/";

const RPC_SOURCE: Record<string, string> = { flag: "--rpc", foundry: "foundry.toml", saved: "quench rpc", default: "public RPC" };

function Link({ href, children }: { href: string; children: React.ReactNode }) {
	return (
		<a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-mono text-xs underline-offset-2 hover:underline">
			{children} <ExternalLink className="size-3 opacity-50" />
		</a>
	);
}

export function AboutButton() {
	const [open, setOpen] = useState(false);
	return (
		<>
			<Button variant="ghost" size="icon-sm" title="About quench" aria-label="About quench" onClick={() => setOpen(true)}><Info /></Button>
			{open && <AboutDialog onClose={() => setOpen(false)} />}
		</>
	);
}

function AboutDialog({ onClose }: { onClose(): void }) {
	const { session } = useApp();
	const [info, setInfo] = useState<About | null | undefined>();
	useEffect(() => void api<About>("/api/about").then(setInfo, () => setInfo(null)), []);
	return (
		<Dialog open onOpenChange={(o) => !o && onClose()}>
			<DialogContent className="sm:max-w-lg">
				<DialogHeader>
					<DialogTitle className="flex items-center gap-2"><QuenchIcon className="size-6" /> quench</DialogTitle>
					<DialogDescription className="sr-only">Versions, project and settings</DialogDescription>
				</DialogHeader>

				{info === undefined ? (
					<div className="flex justify-center py-6 text-muted-foreground"><Loader2 className="animate-spin" /></div>
				) : info === null ? (
					<p className="text-sm text-destructive">Couldn't load the details from quench.</p>
				) : (
					<div className="grid gap-4">
						<div className="grid gap-1.5">
							<Row wide label="quench">
								<Link href={REPO}>{info.quench.version}{info.quench.commit ? ` (${info.quench.commit})` : ""}</Link>{" "}
								<span className="text-xs text-muted-foreground">· {info.quench.how}</span>
							</Row>
							<Row wide label="Foundry">{info.foundry ? <Link href={FOUNDRY}>{info.foundry}</Link> : <span className="text-muted-foreground">forge not found</span>}</Row>
							{info.compilers.length > 0 && <Row wide label="Compiler">{info.compilers.map(compilerLabel).join(", ")}</Row>}
						</div>
						<div className="grid gap-1.5 border-t pt-4">
							<Row wide label="Project"><span className="font-mono text-xs break-all">{info.project.root}</span></Row>
							{info.project.profile !== "default" && <Row wide label="Profile">{info.project.profile}</Row>}
							<Row wide label="Chain">{session.chain.name} <span className="text-muted-foreground">({session.chain.id})</span></Row>
							<Row wide label="RPC"><span className="font-mono text-xs break-all">{info.rpc.url}</span> <span className="text-xs text-muted-foreground">· {RPC_SOURCE[info.rpc.source] ?? info.rpc.source}</span></Row>
							<Row wide label="Records">{info.records ? <span className="font-mono text-xs break-all">{info.records}</span> : <span className="text-muted-foreground">a temp folder (anvil)</span>}</Row>
							<Row wide label="Settings"><span className="font-mono text-xs break-all">{info.configDir}</span></Row>
						</div>
						<div className="flex items-center gap-1 border-t pt-4 text-sm text-muted-foreground">
							Update with <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">quench upgrade</code>
							<CopyButton text="quench upgrade" />
						</div>
					</div>
				)}
			</DialogContent>
		</Dialog>
	);
}
