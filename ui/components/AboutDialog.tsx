// The header's (i): versions of quench and the tools it runs, this session, and links.

import { Anvil, BookOpen, Bug, ExternalLink, Hammer, Info, KeyRound, Loader2, ShieldCheck } from "lucide-react";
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

const RPC_SOURCE: Record<string, string> = { flag: "--rpc", foundry: "foundry.toml", saved: "quench rpc", default: "public RPC" };

function GithubMark() {
	return (
		<svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
			<path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
		</svg>
	);
}

function Link({ href, icon, children }: { href: string; icon: React.ReactNode; children: React.ReactNode }) {
	return (
		<Button asChild variant="outline" size="sm" className="justify-start">
			<a href={href} target="_blank" rel="noreferrer">
				{icon} {children} <ExternalLink className="ml-auto opacity-50" />
			</a>
		</Button>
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
					<DialogTitle className="flex items-center gap-2">
						<QuenchIcon className="size-6" /> quench
					</DialogTitle>
					<DialogDescription>Browser-signed deployments for Foundry projects.</DialogDescription>
				</DialogHeader>

				{info === undefined ? (
					<div className="flex justify-center py-6 text-muted-foreground"><Loader2 className="animate-spin" /></div>
				) : info === null ? (
					<p className="text-sm text-destructive">Couldn't load the details from quench.</p>
				) : (
					<div className="grid gap-4">
						<div className="grid gap-1.5">
							<Row wide label="quench"><span className="font-mono text-xs">{info.quench.version}{info.quench.commit ? ` (${info.quench.commit})` : ""}</span> <span className="text-xs text-muted-foreground">· {info.quench.how}</span></Row>
							<Row wide label="forge"><span className="font-mono text-xs">{info.forge ?? "not found"}</span></Row>
							{session.anvil && <Row wide label="anvil"><span className="font-mono text-xs">{info.anvil ?? "not found"}</span></Row>}
							<Row wide label="Bun"><span className="font-mono text-xs">{info.bun}</span></Row>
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
						<div className="grid gap-1.5 border-t pt-4 text-sm">
							<div className="flex items-center gap-1 text-muted-foreground">
								Update with <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">quench upgrade</code>
								<CopyButton text="quench upgrade" />
							</div>
							<div className="grid grid-cols-2 gap-2">
								<Link href={REPO} icon={<GithubMark />}>quench on GitHub</Link>
								<Link href={`${REPO}/issues`} icon={<Bug />}>Report an issue</Link>
								<Link href={`${REPO}#readme`} icon={<BookOpen />}>Documentation</Link>
								<Link href="https://www.getfoundry.sh/" icon={session.anvil ? <Anvil /> : <Hammer />}>Foundry</Link>
								<Link href="https://etherscan.io/apidashboard" icon={<KeyRound />}>Etherscan API keys</Link>
								<Link href="https://sourcify.dev/" icon={<ShieldCheck />}>Sourcify</Link>
							</div>
						</div>
					</div>
				)}
			</DialogContent>
		</Dialog>
	);
}
