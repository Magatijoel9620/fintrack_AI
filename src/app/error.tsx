"use client";

import { useEffect } from "react";
import { friendlyAppError } from "@/lib/app-errors.mjs";

export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    // The framework digest is safe to correlate with server logs; avoid echoing raw error details.
    console.error("FinAI route error", { digest: error.digest ?? "unavailable" });
  }, [error]);

  return (
    <main className="mx-auto flex min-h-[60vh] max-w-xl flex-col items-center justify-center gap-4 px-6 py-16 text-center">
      <div className="rounded-full bg-destructive/10 px-4 py-2 text-sm font-semibold text-destructive">Something went wrong</div>
      <h1 className="text-2xl font-bold tracking-tight">FinAI could not load this part of the workspace.</h1>
      <p className="max-w-md text-sm leading-6 text-muted-foreground">{friendlyAppError(error, "An unexpected application error occurred. Your saved business records have not been intentionally changed by this error screen.")}</p>
      <button type="button" onClick={reset} className="min-h-11 rounded-lg bg-primary px-5 py-2 text-sm font-semibold text-primary-foreground">Try again</button>
    </main>
  );
}
