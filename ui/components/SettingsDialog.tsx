import { DollarSign, KeyRound, Loader2, Settings as SettingsIcon, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useApp } from "../context.ts";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { Separator } from "./ui/separator.tsx";
import { Switch } from "./ui/switch.tsx";

export function SettingsDialog({ open, onOpenChange }: { open: boolean; onOpenChange(open: boolean): void }) {
	const { settings, saveSettings } = useApp();
	const [key, setKey] = useState("");
	const [showPrices, setShowPrices] = useState(true);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	useEffect(() => {
		if (!open) return;
		setKey("");
		setError(undefined);
		setShowPrices(settings?.showPrices ?? true);
	}, [open, settings?.showPrices]);

	const run = async (patch: Parameters<typeof saveSettings>[0], close = false) => {
		setBusy(true);
		setError(undefined);
		try {
			await saveSettings(patch);
			setKey("");
			if (close) onOpenChange(false);
		} catch (err) {
			setError((err as Error).message);
		} finally {
			setBusy(false);
		}
	};

	const e = settings?.etherscan;
	const home = (p: string) => (settings?.home && p.startsWith(settings.home) ? "~" + p.slice(settings.home.length) : p);

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-lg">
				<DialogHeader>
					<DialogTitle className="flex items-center gap-2"><SettingsIcon className="size-4" /> Settings</DialogTitle>
					<DialogDescription>
						Saved for all projects in <span className="font-mono">{settings ? home(settings.globalEnvFile).replace(/\.env$/, "") : "~/.config/quench/"}</span>
					</DialogDescription>
				</DialogHeader>

				<div className="grid gap-3">
					<Label htmlFor="etherscan-key" className="flex items-center gap-2"><KeyRound className="size-4" /> Etherscan API key</Label>
					<div className="flex items-center gap-2 text-sm">
						{e?.set ? (
							<>
								<Badge variant="secondary" className="font-mono">{e.masked ?? "set"}</Badge>
								<span className="truncate text-xs text-muted-foreground" title={e.source ?? ""}>from {home(e.source ?? "")}</span>
							</>
						) : (
							<span className="text-muted-foreground">Not set — Etherscan verification is off.</span>
						)}
					</div>
					{e?.overridden && (
						<p className="text-xs text-warning">
							Your shell or the project's .env sets ETHERSCAN_API_KEY, which takes priority over the key saved here.
						</p>
					)}
					<div className="flex gap-2">
						<Input
							id="etherscan-key"
							className="font-mono text-xs"
							autoComplete="off"
							spellCheck={false}
							placeholder={e?.set ? "Enter a new key to replace it" : "Paste your key"}
							value={key}
							onChange={(ev) => setKey(ev.target.value)}
						/>
						{e?.set && e.source === settings?.globalEnvFile && (
							<Button type="button" variant="outline" size="icon" title="Remove the saved key" disabled={busy} onClick={() => run({ etherscanKey: null })}>
								<Trash2 />
							</Button>
						)}
					</div>
					<p className="text-xs text-muted-foreground">
						One Etherscan v2 key works on every chain. Stored in <span className="font-mono">{settings ? home(settings.globalEnvFile) : ""}</span> (readable only by you).
					</p>
				</div>

				<Separator />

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
						onClick={() => run({ ...(key.trim() ? { etherscanKey: key.trim() } : {}), showPrices }, true)}
					>
						{busy && <Loader2 className="animate-spin" />} Save
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
