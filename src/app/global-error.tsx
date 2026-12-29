"use client";

import { useEffect } from "react";
import { friendlyAppError } from "@/lib/app-errors.mjs";

export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error("FinAI root layout error", { digest: error.digest ?? "unavailable" });
  }, [error]);

  return (
    <html lang="en">
      <body style={{ margin: 0, minHeight: "100vh", display: "grid", placeItems: "center", padding: "24px", background: "#f8fafc", color: "#0f172a", fontFamily: "system-ui, sans-serif" }}>
        <main style={{ width: "100%", maxWidth: 520, textAlign: "center" }}>
          <p style={{ color: "#b91c1c", fontWeight: 700 }}>FinAI encountered an application error</p>
          <h1 style={{ fontSize: 28, lineHeight: 1.2 }}>The workspace could not start.</h1>
          <p style={{ color: "#475569", lineHeight: 1.6 }}>{friendlyAppError(error, "An unexpected application error occurred. Please retry or return to FinAI later.")}</p>
          <button type="button" onClick={reset} style={{ minHeight: 44, border: 0, borderRadius: 8, padding: "10px 20px", background: "#0f766e", color: "white", fontWeight: 700, cursor: "pointer" }}>Try again</button>
        </main>
      </body>
    </html>
  );
}
