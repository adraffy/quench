import { Compass, DollarSign, KeyRound, Loader2, Settings as SettingsIcon, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { KeyCheck, KeyInfo, KeyKind, Settings } from "../api.ts";
import { api } from "../api.ts";
import { useApp } from "../context.ts";
import { cn } from "../lib/utils.ts";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";
import { Section } from "./Section.tsx";
import { Switch } from "./ui/switch.tsx";

export function SettingsDialog({ open, onOpenChange }: { open: boolean; onOpenChange(open: boolean): void }) {
	const { settings, saveSettings } = useApp();
	const [key, setKey] = useState("");
	const [blockscoutKey, setBlockscoutKey] = useState("");
	const [showPrices, setShowPrices] = useState(true);
	const [explorer, setExplorer] = useState<Settings["explorer"]>("etherscan");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [checks, setChecks] = useState<Partial<Record<KeyKind, KeyCheck | "checking">>>({});

	useEffect(() => {
		if (!open) return;
		setKey("");
		setBlockscoutKey("");
		setError(undefined);
		setChecks({});
		setShowPrices(settings?.showPrices ?? true);
		setExplorer(settings?.explorer ?? "etherscan");
	}, [open, settings?.showPrices, settings?.explorer]);

	const run = async (patch: Parameters<typeof saveSettings>[0], close = false) => {
		setBusy(true);
		setError(undefined);
		try {
			const results = await saveSettings(patch);
			// only what was saved (or removed): the other field may hold a key not saved yet
			if (patch.etherscanKey !== undefined) setKey("");
			if (patch.blockscoutKey !== undefined) setBlockscoutKey("");
			// what was said about a removed key no longer applies
			setChecks((was) => ({ ...was, ...(patch.etherscanKey === null ? { etherscan: undefined } : {}), ...(patch.blockscoutKey === null ? { blockscout: undefined } : {}), ...results }));
			// stay open when a saved key has something to say
			if (close && Object.values(results).every((r) => r.status === "ok")) onOpenChange(false);
		} catch (err) {
			setError((err as Error).message);
		} finally {
			setBusy(false);
		}
	};

	const check = async (key: KeyKind) => {
		setChecks((was) => ({ ...was, [key]: "checking" }));
		const r = await api<KeyCheck>("/api/settings/check", { key }).catch((err): KeyCheck => ({ status: "unchecked", message: (err as Error).message }));
		setChecks((was) => ({ ...was, [key]: r }));
	};

	const home = (p: string) => (settings?.home && p.startsWith(settings.home) ? "~" + p.slice(settings.home.length) : p);

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
				<DialogHeader>
					<DialogTitle className="flex items-center gap-2"><SettingsIcon className="size-4" /> Settings</DialogTitle>
					<DialogDescription className="[overflow-wrap:anywhere]">
						Saved for all projects in <span className="font-mono">{settings ? home(settings.globalEnvFile).replace(/\.env$/, "") : "~/.config/quench/"}</span>
					</DialogDescription>
				</DialogHeader>

				<div className="grid min-w-0 gap-2">
					<Label htmlFor="explorer" className="flex items-center gap-2"><Compass className="size-4" /> Block explorer</Label>
					<Select value={explorer} onValueChange={(v) => setExplorer(v as Settings["explorer"])}>
						<SelectTrigger id="explorer" size="sm" className="w-full"><SelectValue /></SelectTrigger>
						<SelectContent>
							<ExplorerItem value="etherscan" name="Etherscan" url={settings?.explorers.etherscan} />
							<ExplorerItem value="blockscout" name="Blockscout" url={settings?.explorers.blockscout} />
						</SelectContent>
					</Select>
					<p className="text-xs text-muted-foreground">Where address and transaction links open. A chain without the one you pick uses the explorer it has.</p>
				</div>

				<Section title="API keys" icon={<KeyRound />}>
					<div className="grid min-w-0 gap-5">
						<ApiKeyField
							id="etherscan-key"
							title="Etherscan"
							info={settings?.etherscan}
							unset="Not set: Etherscan verification is off."
							variable="ETHERSCAN_API_KEY"
							value={key}
							onChange={setKey}
							busy={busy}
							onRemove={() => run({ etherscanKey: null })}
							check={checks.etherscan}
							onCheck={() => check("etherscan")}
						>
							One Etherscan v2 key works on every chain.
						</ApiKeyField>
						<ApiKeyField
							id="blockscout-key"
							title="Blockscout"
							info={settings?.blockscout}
							unset="Not set: optional, but some explorers refuse forge without it."
							variable="BLOCKSCOUT_API_KEY"
							value={blockscoutKey}
							onChange={setBlockscoutKey}
							busy={busy}
							onRemove={() => run({ blockscoutKey: null })}
							check={checks.blockscout}
							onCheck={() => check("blockscout")}
						>
							For the explorers Blockscout runs, on the chains your plan covers. Get one at{" "}
							<a href="https://dev.blockscout.com" target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">dev.blockscout.com</a>.
						</ApiKeyField>
						<p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
							Stored in <span className="font-mono">{settings ? home(settings.globalEnvFile) : ""}</span> (readable only by you).
						</p>
					</div>
				</Section>

				<div className="flex items-start justify-between gap-4">
					<div className="grid gap-1">
						<Label htmlFor="show-prices" className="flex items-center gap-2"><DollarSign className="size-4" /> Show costs in USD</Label>
						<p className="text-xs text-muted-foreground">
							For ETH and other common gas tokens (POL, CELO, BNB, AVAX, xDAI, MNT). Prices come from Coinbase (CoinGecko as a fallback); no account or key needed.
						</p>
					</div>
					<Switch id="show-prices" checked={showPrices} onCheckedChange={setShowPrices} />
				</div>

				{error && <p className="text-sm text-destructive">{error}</p>}

				<DialogFooter>
					<Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
					<Button
						type="button"
						disabled={busy}
						onClick={() => run({ ...(key.trim() ? { etherscanKey: key.trim() } : {}), ...(blockscoutKey.trim() ? { blockscoutKey: blockscoutKey.trim() } : {}), showPrices, explorer }, true)}
					>
						{busy && <Loader2 className="animate-spin" />} Save
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/** An explorer choice, and the site it means on this chain. */
function ExplorerItem({ value, name, url }: { value: Settings["explorer"]; name: string; url?: string | null }) {
	return (
		<SelectItem value={value}>
			{name} <span className="text-muted-foreground">{url ? new URL(url).host : "none on this chain"}</span>
		</SelectItem>
	);
}

/** One API key: whether it's set and from where, buttons to check or forget it, and a field to replace it. */
function ApiKeyField({ id, title, info, unset, variable, value, onChange, busy, onRemove, check, onCheck, children }: {
	id: string;
	title: string;
	info?: KeyInfo;
	/** what not having it means */
	unset: string;
	variable: string;
	value: string;
	onChange(v: string): void;
	busy: boolean;
	onRemove(): void;
	/** whether the key in use works, once asked */
	check?: KeyCheck | "checking";
	onCheck(): void;
	children: React.ReactNode;
}) {
	const { settings } = useApp();
	const home = (p: string) => (settings?.home && p.startsWith(settings.home) ? "~" + p.slice(settings.home.length) : p);
	return (
		<div className="grid min-w-0 gap-2">
			<Label htmlFor={id}>{title}</Label>
			<div className="flex min-w-0 items-center gap-2 text-sm">
				{info?.set ? (
					<>
						<Badge variant="secondary" className="font-mono">{info.masked ?? "set"}</Badge>
						<span className="truncate text-xs text-muted-foreground" title={info.source ?? ""}>from {home(info.source ?? "")}</span>
						{/* what can be done with the saved key; the field below is for a new one */}
						<span className="ml-auto flex shrink-0 items-center gap-1.5">
							{info.masked && (
								<Button type="button" variant="outline" size="xs" disabled={check === "checking"} aria-label={`Check the ${title} key`} onClick={onCheck}>
									{check === "checking" && <Loader2 className="animate-spin" />} Check
								</Button>
							)}
							{info.source === settings?.globalEnvFile && (
								<Button type="button" variant="outline" size="icon-xs" title="Remove the saved key" aria-label={`Remove the saved ${title} key`} disabled={busy} onClick={onRemove}>
									<Trash2 />
								</Button>
							)}
						</span>
					</>
				) : (
					<span className="text-xs text-muted-foreground">{unset}</span>
				)}
			</div>
			{check && check !== "checking" && (
				<p className={cn("text-xs [overflow-wrap:anywhere]", check.status === "ok" ? "text-success" : check.status === "rejected" ? "text-destructive" : "text-warning")}>
					{check.status === "unchecked" ? `Not checked: ${check.message}` : check.message.charAt(0).toUpperCase() + check.message.slice(1)}
				</p>
			)}
			{info?.overridden && <p className="text-xs text-warning">Your shell or the project's .env sets {variable}, which takes priority over the key saved here.</p>}
			<Input
				id={id}
				className="font-mono text-xs"
				autoComplete="off"
				spellCheck={false}
				placeholder={info?.set ? "Enter a new key to replace it" : "Paste your key"}
				value={value}
				onChange={(ev) => onChange(ev.target.value)}
			/>
			<p className="text-xs text-muted-foreground">{children}</p>
		</div>
	);
}
