import type { Metadata } from "next";
import "./globals.css";
import { ThemeProvider } from "@/components/theme-provider";
import { AuthProvider } from "@/context/auth-context";
import { InventoryProvider } from "@/context/inventory-context";
import { AppProvider } from "@/context/app-context";
import { Toaster } from "@/components/ui/toaster";
import DeploymentUpdateGuard from "@/components/deployment-update-guard";
import { getDeploymentVersion } from "@/lib/deployment-version.mjs";

export const metadata: Metadata = {
  title: "FinAI — Inventory & Business Finance",
  description:
    "Stock, sales, purchasing and business intelligence in one clear workspace.",
  applicationName: "FinAI",
  icons: { icon: "/finai.png", shortcut: "/finai.png", apple: "/finai.png" },
  manifest: "/manifest.json",
};
export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body
        className="font-body antialiased"
      >
        <DeploymentUpdateGuard deploymentVersion={getDeploymentVersion()} />
        <ThemeProvider
          attribute="class"
          defaultTheme="light"
          enableSystem
          disableTransitionOnChange
        >
          <AuthProvider>
            <InventoryProvider>
              <AppProvider>
                {children}
                <Toaster />
              </AppProvider>
            </InventoryProvider>
          </AuthProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
