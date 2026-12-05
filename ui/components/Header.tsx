import { ChevronDown, FlaskConical, Layers, ListChecks, Loader2, LogOut, Moon, Rocket, Settings, Sun, Unplug, Wallet } from "lucide-react";
import type { Address } from "viem";
import { isUserRejection } from "../wallet.ts";
import { connect, disconnect, switchChain, useWallet } from "../wallet.ts";
import { useState } from "react";
import { api, ApiError } from "../api.ts";
import { useApp } from "../context.ts";
import { QuenchIcon } from "./QuenchIcon.tsx";
import { AboutButton } from "./AboutDialog.tsx";
import { usePrimaryName } from "../lib/ens.ts";
import { shortAddr } from "../lib/format.ts";
import { setTheme, useTheme } from "../lib/theme.ts";
import { cn } from "../lib/utils.ts";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

export type Tab = "plan" | "deploy" | "deployments";

export function Header({ tab, onTab }: { tab: Tab; onTab(t: Tab): void }) {
	const { session, deployments, pending, openSettings } = useApp();
	const confirming = pending.filter((p) => p.status === "pending").length;
	const c = session.chain;
	return (
		<header className="sticky top-0 z-20 border-b bg-background/90 backdrop-blur">
			<div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5 sm:px-6">
				<ProjectName />
				<Tooltip>
					<TooltipTrigger asChild>
						<Badge
							variant="outline"
							className={cn(
								"gap-1.5 py-1 text-xs font-semibold",
								session.anvil && "border-dashed",
							)}
						>
							{session.anvil ? <FlaskConical className="text-warning" /> : <span className={cn("size-2 rounded-full", c.testnet ? "bg-success" : "bg-primary")} title={c.testnet ? "testnet" : "a live chain: real funds"} />}
							{c.name} <span className="font-normal text-muted-foreground">· {c.id}</span>
						</Badge>
					</TooltipTrigger>
					<TooltipContent>
						{session.anvil
							? `anvil${session.anvil.fork ? `, forked at block ${session.anvil.forkBlock}` : ""} · ${session.rpc.url}`
							: `RPC: ${session.rpc.url} (${session.rpc.source})`}
					</TooltipContent>
				</Tooltip>
				<nav className="flex gap-1">
					{session.script ? (
						<Button variant={tab === "plan" ? "secondary" : "ghost"} size="sm" onClick={() => onTab("plan")}><ListChecks /> Plan</Button>
					) : (
						<Button variant={tab === "deploy" ? "secondary" : "ghost"} size="sm" onClick={() => onTab("deploy")}><Rocket /> Deploy</Button>
					)}
					<Button variant={tab === "deployments" ? "secondary" : "ghost"} size="sm" onClick={() => onTab("deployments")}>
						{confirming ? <Loader2 className="animate-spin" /> : <Layers />} Deployments {deployments.length > 0 && <span className="text-muted-foreground">{deployments.length}</span>}
					</Button>
				</nav>
				<div className="ml-auto flex items-center gap-2">
					<AboutButton />
					<ThemeToggle />
					<Button variant="ghost" size="icon-sm" title="Settings" onClick={openSettings}><Settings /></Button>
					<WalletMenu />
				</div>
			</div>
			<HeartbeatBanner />
			<ChainBanner />
		</header>
	);
}

function HeartbeatBanner() {
	const { beat } = useApp();
	if (beat === "ok") return null;
	return (
		<div role="alert" className="flex flex-wrap items-center gap-2 border-t bg-destructive/10 px-4 py-2 text-sm text-destructive sm:px-6">
			<Unplug className="size-4 shrink-0" />
			{beat === "down" ? (
				<span>
					<b>quench stopped responding.</b> Start it again in your terminal, then open the new URL.
				</span>
			) : (
				<span>
					<b>quench was restarted,</b> so this page's link has expired. Open the new URL printed in your terminal.
				</span>
			)}
		</div>
	);
}

function ChainBanner() {
	const { session } = useApp();
	const w = useWallet();
	if (!w.account || w.chainId === session.chain.id) return null;
	return (
		<div className="flex flex-wrap items-center gap-3 border-t bg-warning/10 px-4 py-2 text-sm text-warning sm:px-6">
			Your wallet is on chain {w.chainId}; quench is deploying to {session.chain.name} ({session.chain.id}).
			<Button size="xs" variant="outline" onClick={() => switchChain(session.chain).catch((e) => alert(e.message))}>
				Switch to {session.chain.name}
			</Button>
		</div>
	);
}

/** Connect button / wallet picker, or the connected account. */
/** At the top of the preview or summary when there's no wallet to sign with. */
export function NoWalletAlert() {
	const w = useWallet();
	if (w.account || w.wallets.length) return null;
	return (
		<p className="flex gap-2 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
			<Unplug className="mt-0.5 size-4 shrink-0" /> No browser wallet found.
		</p>
	);
}

export function WalletMenu({ big = false }: { big?: boolean }) {
	const w = useWallet();
	const dev = w.current?.dev;
	const name = usePrimaryName(w.account);
	const onError = (e: unknown) => !isUserRejection(e) && alert((e as Error).message);

	if (w.account && dev) {
		return (
			<div className="flex items-center gap-2">
				<Select value={w.account} onValueChange={(a) => dev.select(a as Address)}>
					<SelectTrigger size="sm" className="font-mono text-xs" title={w.account}>
						<SelectValue>
							#{dev.accounts.indexOf(w.account)} {name ? <span className="max-w-40 truncate font-sans font-medium">{name}</span> : shortAddr(w.account)}
						</SelectValue>
					</SelectTrigger>
					<SelectContent>
						{dev.accounts.map((a, i) => (
							<SelectItem key={a} value={a} className="font-mono text-xs">#{i} {shortAddr(a)}</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>
		);
	}

	if (w.account) {
		return (
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button variant="outline" size="sm" className="font-mono text-xs" title={w.account}>
						{w.current?.info.icon ? <img src={w.current.info.icon} alt="" className="size-4 rounded-sm" /> : <Wallet />}
						{name ? <span className="max-w-40 truncate font-sans font-medium">{name}</span> : shortAddr(w.account)}
						{w.smartAccount && <Badge variant="secondary" className="font-sans">smart account</Badge>}
						<ChevronDown className="opacity-60" />
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end">
					{name && <DropdownMenuLabel className="pb-0 text-sm">{name}</DropdownMenuLabel>}
					<DropdownMenuLabel className="font-mono text-xs">{w.account}</DropdownMenuLabel>
					<DropdownMenuLabel className="text-xs font-normal text-muted-foreground">via {w.current?.info.name}</DropdownMenuLabel>
					<DropdownMenuSeparator />
					<DropdownMenuItem onClick={() => disconnect()}><LogOut /> Disconnect</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		);
	}

	if (!w.wallets.length) {
		return <span className="text-xs text-muted-foreground">No browser wallet found</span>;
	}
	const size = big ? "lg" : "sm";
	if (w.wallets.length === 1) {
		return <Button size={size} className={big ? "w-full" : ""} onClick={() => connect(w.wallets[0]!).catch(onError)}><Wallet /> Connect wallet</Button>;
	}
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button size={size} className={big ? "w-full" : ""}><Wallet /> Connect wallet <ChevronDown /></Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				{w.wallets.map((x) => (
					<DropdownMenuItem key={x.info.uuid} onClick={() => connect(x).catch(onError)}>
						{x.info.icon ? <img src={x.info.icon} alt="" className="size-4 rounded-sm" /> : <Wallet />} {x.info.name}
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

function ThemeToggle() {
	const theme = useTheme();
	const next = theme === "dark" ? "light" : "dark";
	return (
		<Button variant="ghost" size="icon-sm" title={`Switch to ${next} mode`} aria-label={`Switch to ${next} mode`} onClick={() => setTheme(next)}>
			{theme === "dark" ? <Sun /> : <Moon />}
		</Button>
	);
}

/**
 * The quench icon and the project's folder name. For a browser on quench's machine it's a button
 * that shows the folder in Finder (or Explorer, or the file manager), like Show file.
 */
function ProjectName() {
	const { session } = useApp();
	const [error, setError] = useState<string>();
	const inner = (
		<>
			<QuenchIcon className="size-6 shrink-0" /> <span className="truncate">{session.project.name}</span>
		</>
	);
	const look = "flex min-w-0 items-center gap-2 text-base font-bold tracking-tight";
	if (!session.reveal) return <div className={look} title={`quench · ${session.project.name}`}>{inner}</div>;
	return (
		<button
			type="button"
			className={cn(look, "-mx-1.5 rounded-md px-1.5 py-0.5 hover:bg-accent", error && "text-destructive")}
			title={error ?? `Show the project folder in ${session.reveal}`}
			onClick={() => {
				setError(undefined);
				api("/api/reveal", { path: "." }).catch((e) => setError(e instanceof ApiError ? e.message : (e as Error).message));
			}}
		>
			{inner}
		</button>
	);
}
