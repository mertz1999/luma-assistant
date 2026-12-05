import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { getClaudeAuthStatus, startClaudeLogin, type ClaudeLoginResult } from "@/lib/api";
import { Button } from "@/components/ui/button";

// Shows a popup whenever the app's Claude profile is signed out, with a one-click
// way to open a terminal and run the (long-lived) login. Polls so it appears if the
// profile logs out mid-session and closes itself once sign-in succeeds.
export function ClaudeLoginGate(): JSX.Element | null {
  const [dismissed, setDismissed] = useState(false);
  const [result, setResult] = useState<ClaudeLoginResult | null>(null);

  const status = useQuery({
    queryKey: ["claude-auth-status"],
    queryFn: getClaudeAuthStatus,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
    staleTime: 10_000,
  });

  const login = useMutation({
    mutationFn: startClaudeLogin,
    onSuccess: setResult,
  });

  // Reset the dismissal (and any stale command hint) once the profile is signed in,
  // so a later logout re-opens the popup.
  useEffect(() => {
    if (status.data?.loggedIn) {
      setDismissed(false);
      setResult(null);
    }
  }, [status.data?.loggedIn]);

  const loggedOut = status.data?.loggedIn === false;
  const open = loggedOut && !dismissed;
  if (!open) return null;

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) setDismissed(true); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[80] bg-black/60" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-[90] w-[min(460px,calc(100vw-24px))] -translate-x-1/2 -translate-y-1/2 rounded-lg border border-card-border bg-surface-1 p-5 shadow-xl outline-none">
          <Dialog.Title className="text-base font-semibold">Claude is signed out</Dialog.Title>
          <Dialog.Description className="mt-1 text-xs text-foreground/65">
            Luma can&apos;t run Claude until you sign in. This signs in the app&apos;s own Claude profile and
            does not touch your personal CLI login.
          </Dialog.Description>

          {status.data?.configDirectory ? (
            <p className="mt-2 break-all text-[11px] text-foreground/45" title={status.data.configDirectory}>
              Profile: {status.data.configDirectory}
            </p>
          ) : null}

          <div className="mt-4 space-y-3">
            <Button onClick={() => login.mutate()} disabled={login.isPending}>
              {login.isPending ? "Opening terminal…" : "Open login terminal"}
            </Button>

            {result?.opened ? (
              <p className="text-xs text-foreground/70">
                A terminal opened — complete the browser sign-in there, then choose Re-check.
              </p>
            ) : null}

            {result && !result.opened ? (
              <div className="rounded-md border border-card-border bg-surface-2 p-2 text-xs">
                <p className="mb-1 text-foreground/70">Run this in a terminal, then choose Re-check:</p>
                <code className="block break-all">{result.command}</code>
              </div>
            ) : null}

            {login.isError ? (
              <p className="text-xs text-red-500">Could not open a terminal. Run the login command manually.</p>
            ) : null}

            <div className="flex items-center gap-2">
              <Button variant="ghost" onClick={() => void status.refetch()} disabled={status.isFetching}>
                {status.isFetching ? "Checking…" : "Re-check"}
              </Button>
              <Dialog.Close asChild>
                <Button variant="ghost">Dismiss</Button>
              </Dialog.Close>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
