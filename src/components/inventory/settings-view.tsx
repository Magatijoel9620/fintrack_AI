"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, Bell, Building2, FileText, Info, Mail, Save, ShoppingBag, Smartphone, Wallet } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useInventory } from "@/context/inventory-context";
import { useApp } from "@/context/app-context";
import { useAuth } from "@/context/auth-context";
import { Currency } from "@/types";
import { db } from "@/lib/firebase";
import { doc, getDoc, serverTimestamp, setDoc } from "firebase/firestore";
import { useToast } from "@/hooks/use-toast";
import { usePushNotifications } from "@/hooks/use-push-notifications";

type AlertKey = "lowStock" | "outOfStock" | "salesRecorded" | "purchasesReceived" | "paymentDue" | "budgetThreshold" | "subscriptionExpiry" | "businessInsights" | "unusualExpenses" | "cashflowWarnings" | "grossMarginWarnings" | "dailySummary";
type AlertPreferences = Record<AlertKey, boolean> & { invoiceOverdueDays: number; deliveryEmailEnabled: boolean; deliveryPushEnabled: boolean };
const ALERT_KEYS: AlertKey[] = ["lowStock", "outOfStock", "salesRecorded", "purchasesReceived", "paymentDue", "budgetThreshold", "subscriptionExpiry", "businessInsights", "unusualExpenses", "cashflowWarnings", "grossMarginWarnings", "dailySummary"];
const DEFAULT_ALERTS: AlertPreferences = {
  lowStock: true,
  outOfStock: true,
  salesRecorded: false,
  purchasesReceived: false,
  paymentDue: true,
  budgetThreshold: true,
  subscriptionExpiry: true,
  businessInsights: true,
  unusualExpenses: true,
  cashflowWarnings: true,
  grossMarginWarnings: true,
  dailySummary: false,
  invoiceOverdueDays: 30,
  deliveryEmailEnabled: false,
  deliveryPushEnabled: false,
};
const ALERT_OPTIONS: { key: AlertKey; title: string; description: string; Icon: typeof Bell }[] = [
  { key: "lowStock", title: "Low-stock reminders", description: "Highlight products that reach or fall below their reorder level.", Icon: AlertTriangle },
  { key: "outOfStock", title: "Out-of-stock alerts", description: "Flag products that have no available quantity.", Icon: AlertTriangle },
  { key: "salesRecorded", title: "Sales activity", description: "Surface a workspace alert when a sale is recorded.", Icon: ShoppingBag },
  { key: "purchasesReceived", title: "Purchase activity", description: "Surface a workspace alert when stock is received through a purchase.", Icon: Building2 },
  { key: "paymentDue", title: "Overdue invoices and supplier bills", description: "Notify when customer invoices or supplier bills pass their due date.", Icon: Wallet },
  { key: "budgetThreshold", title: "Budget threshold alerts", description: "Notify when recorded monthly expenses reach 80% and 100% of your budget.", Icon: FileText },
  { key: "subscriptionExpiry", title: "Subscription expiry reminders", description: "Receive reminders 7, 3 and 1 day before a trial or paid period ends.", Icon: Bell },
  { key: "businessInsights", title: "Sales trend insights", description: "Highlight material week-over-week changes in net sales after returns, with suggested follow-up actions.", Icon: Info },
  { key: "unusualExpenses", title: "Unusual expense detection", description: "Compare recent expenses against the same category's 90-day history and flag material outliers when enough history exists.", Icon: AlertTriangle },
  { key: "cashflowWarnings", title: "Cashflow and runway warnings", description: "Estimate liquidity cover from active cash, M-Pesa and bank accounts using recent net cash movement.", Icon: Wallet },
  { key: "grossMarginWarnings", title: "Gross margin decline", description: "Flag a material decline in rolling gross margin using saved sale cost snapshots and recorded returns.", Icon: Info },
  { key: "dailySummary", title: "Daily business summary", description: "Opt in to a previous-day summary of sales, purchases and expenses at 8:00 AM.", Icon: FileText },
];

function mergeAlerts(value: unknown): AlertPreferences {
  if (!value || typeof value !== "object") return DEFAULT_ALERTS;
  const source = value as Partial<Record<AlertKey, unknown>> & { invoiceOverdueDays?: unknown; deliveryEmailEnabled?: unknown; deliveryPushEnabled?: unknown };
  const flags = Object.fromEntries(ALERT_KEYS.map((key) => [
    key,
    typeof source[key] === "boolean" ? source[key] : DEFAULT_ALERTS[key],
  ])) as Record<AlertKey, boolean>;
  const dueDays = Number(source.invoiceOverdueDays);
  return {
    ...flags,
    invoiceOverdueDays: [7, 14, 30, 60].includes(dueDays) ? dueDays : DEFAULT_ALERTS.invoiceOverdueDays,
    deliveryEmailEnabled: source.deliveryEmailEnabled === true,
    deliveryPushEnabled: source.deliveryPushEnabled === true,
  };
}

export default function SettingsView() {
  const { business, updateBusiness, products, sales, purchases, payments, customers, suppliers, loading: inventoryLoading } = useInventory();
  const { expenses, currencyLocked: financeCurrencyLocked, setCurrency: persistCurrency, loading: financeLoading } = useApp();
  const { user } = useAuth();
  const { toast } = useToast();
  const pushNotifications = usePushNotifications();
  const [form, setForm] = useState({
    name: business.name,
    phone: business.phone || "",
    email: business.email || "",
    address: business.address || "",
    taxNumber: business.taxNumber || "",
  });
  const [currency, setCurrency] = useState<Currency>(business.currency);
  const [savingBusiness, setSavingBusiness] = useState(false);
  const [alerts, setAlerts] = useState<AlertPreferences>(DEFAULT_ALERTS);
  const [loadingAlerts, setLoadingAlerts] = useState(true);
  const [savingAlerts, setSavingAlerts] = useState(false);
  const currencyLocked = business.currencyLocked === true || financeCurrencyLocked
    || products.length > 0 || sales.length > 0 || purchases.length > 0 || payments.length > 0 || expenses.length > 0
    || customers.some((customer) => Number(customer.balance) > 0)
    || suppliers.some((supplier) => Number(supplier.balance) > 0);
  const currencyReady = !inventoryLoading && !financeLoading;

  useEffect(() => {
    setForm({ name: business.name, phone: business.phone || "", email: business.email || "", address: business.address || "", taxNumber: business.taxNumber || "" });
    setCurrency(business.currency);
  }, [business]);

  useEffect(() => {
    let active = true;
    const loadAlerts = async () => {
      setLoadingAlerts(true);
      try {
        if (db && user?.uid) {
          const snapshot = await getDoc(doc(db, "users", user.uid));
          const stored = snapshot.data()?.businessPreferences?.notificationPreferences;
          if (active) setAlerts(mergeAlerts(stored));
        } else if (typeof window !== "undefined") {
          const stored = localStorage.getItem(`finai:${user?.uid || "guest"}:business-alerts:v1`);
          if (active) setAlerts(mergeAlerts(stored ? JSON.parse(stored) : null));
        }
      } catch (error) {
        console.error("Business alert preferences could not be loaded", error);
        if (active) toast({ variant: "destructive", title: "Alert preferences unavailable", description: "Your business profile is still available. Try reloading this page." });
      } finally {
        if (active) setLoadingAlerts(false);
      }
    };
    void loadAlerts();
    return () => { active = false; };
  }, [user?.uid, toast]);

  const saveBusiness = async () => {
    if (savingBusiness) return;
    if (!form.name.trim()) {
      toast({ variant: "destructive", title: "Business name required", description: "Enter the name that should appear on your invoices." });
      return;
    }
    if (form.email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim())) {
      toast({ variant: "destructive", title: "Invalid business email", description: "Enter a valid business email address." });
      return;
    }
    setSavingBusiness(true);
    try {
      if (currency !== business.currency) await persistCurrency(currency);
      await updateBusiness({
        name: form.name.trim(),
        phone: form.phone.trim(),
        email: form.email.trim(),
        address: form.address.trim(),
        taxNumber: form.taxNumber.trim(),
      });
      toast({ title: "Business profile saved", description: "Your business identity and available workspace settings have been updated." });
    } catch (error) {
      toast({ variant: "destructive", title: "Business settings were not saved", description: error instanceof Error ? error.message : "Check your connection and permissions." });
    } finally {
      setSavingBusiness(false);
    }
  };

  const saveAlerts = async () => {
    if (savingAlerts) return;
    setSavingAlerts(true);
    try {
      if (db && user?.uid) {
        await setDoc(doc(db, "users", user.uid), {
          businessPreferences: { notificationPreferences: alerts },
          updatedAt: serverTimestamp(),
        }, { merge: true });
      } else if (typeof window !== "undefined") {
        localStorage.setItem(`finai:${user?.uid || "guest"}:business-alerts:v1`, JSON.stringify(alerts));
      }
      toast({ title: "Alert preferences saved", description: "Your in-app notification and automated alert preferences have been saved." });
    } catch (error) {
      toast({ variant: "destructive", title: "Alert preferences were not saved", description: error instanceof Error ? error.message : "Check your connection and try again." });
    } finally {
      setSavingAlerts(false);
    }
  };

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <section className="space-y-1">
        <p className="text-xs font-semibold uppercase tracking-[.16em] text-primary">Workspace preferences</p>
        <h2 className="font-headline text-2xl font-bold tracking-tight sm:text-3xl">Business settings</h2>
        <p className="max-w-2xl text-sm leading-6 text-muted-foreground">Manage the business identity shown across your workspace and on future invoice documents. Personal account details live in Account profile.</p>
      </section>

      <Card className="rounded-2xl">
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Building2 className="h-5 w-5 text-primary" />Business profile</CardTitle>
          <CardDescription>Your business identity and contact details, kept separate from your personal sign-in profile.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-5 sm:grid-cols-2">
          <div className="sm:col-span-2 space-y-2"><Label htmlFor="business-name">Business name</Label><Input id="business-name" value={form.name} onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))} placeholder="Business or trading name" /></div>
          <div className="space-y-2"><Label htmlFor="business-phone">Business phone</Label><Input id="business-phone" value={form.phone} onChange={(event) => setForm((current) => ({ ...current, phone: event.target.value }))} placeholder="+254…" /></div>
          <div className="space-y-2"><Label htmlFor="business-email">Business email</Label><Input id="business-email" type="email" value={form.email} onChange={(event) => setForm((current) => ({ ...current, email: event.target.value }))} placeholder="office@example.com" /></div>
          <div className="sm:col-span-2 space-y-2"><Label htmlFor="business-address">Business address</Label><Input id="business-address" value={form.address} onChange={(event) => setForm((current) => ({ ...current, address: event.target.value }))} placeholder="Street, town, county" /></div>
          <div className="space-y-2"><Label htmlFor="business-tax">Tax PIN / VAT number</Label><Input id="business-tax" value={form.taxNumber} onChange={(event) => setForm((current) => ({ ...current, taxNumber: event.target.value }))} placeholder="Optional tax reference" /></div>
          <div className="space-y-2">
            <Label htmlFor="business-currency">Workspace currency</Label>
            <Select value={currency} disabled={!currencyReady || currencyLocked} onValueChange={(value) => setCurrency(value as Currency)}>
              <SelectTrigger id="business-currency" className="mt-1"><SelectValue /></SelectTrigger>
              <SelectContent>{(["KES", "USD", "EUR", "GBP", "JPY"] as Currency[]).map((code) => <SelectItem key={code} value={code}>{code}</SelectItem>)}</SelectContent>
            </Select>
            <p className="text-xs leading-5 text-muted-foreground">
              {currencyLocked
                ? "Locked after the first priced product, saved budget or financial record to protect historical amounts."
                : currencyReady
                  ? "Choose the currency before adding products, saving a non-zero budget or recording sales, purchases, payments or expenses."
                  : "Checking your workspace transactions…"}
            </p>
          </div>
          <div className="sm:col-span-2 flex flex-col gap-3 rounded-xl border border-dashed bg-muted/25 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div><p className="text-sm font-semibold">Invoice identity</p><p className="mt-1 text-xs leading-5 text-muted-foreground">Business name, address, phone, email and tax PIN are used by invoice and report views. Currency is fixed after the first priced product, saved budget or financial record to protect historical values.</p></div>
            <FileText className="h-7 w-7 shrink-0 text-primary/70" />
          </div>
          <div className="sm:col-span-2 flex justify-end border-t pt-4"><Button onClick={() => void saveBusiness()} disabled={savingBusiness}><Save className="h-4 w-4" />{savingBusiness ? "Saving business…" : "Save business profile"}</Button></div>
        </CardContent>
      </Card>

      <Card className="rounded-2xl">
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Bell className="h-5 w-5 text-primary" />Notifications & alerts</CardTitle>
          <CardDescription>Choose which business signals should be highlighted for this workspace.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-1">
          {ALERT_OPTIONS.map(({ key, title, description, Icon }) => (
            <div key={key} className="flex items-center justify-between gap-4 rounded-xl px-3 py-3 transition-colors hover:bg-muted/45">
              <div className="flex min-w-0 items-start gap-3"><div className="mt-0.5 rounded-lg bg-primary/10 p-2 text-primary"><Icon className="h-4 w-4" /></div><div className="min-w-0"><Label htmlFor={`alert-${key}`} className="cursor-pointer text-sm font-semibold">{title}</Label><p className="mt-1 text-xs leading-5 text-muted-foreground">{description}</p></div></div>
              <Switch id={`alert-${key}`} checked={alerts[key]} disabled={loadingAlerts || savingAlerts} onCheckedChange={(checked) => setAlerts((current) => ({ ...current, [key]: checked }))} aria-label={title} />
            </div>
          ))}
          <div className="grid gap-2 rounded-xl border p-3 sm:grid-cols-[1fr_180px] sm:items-center">
            <div><Label htmlFor="invoice-overdue-days" className="text-sm font-semibold">Invoice overdue threshold</Label><p className="mt-1 text-xs leading-5 text-muted-foreground">If an invoice has no explicit due date, FinAI treats it as due after this many days from its issue date.</p></div>
            <Select value={String(alerts.invoiceOverdueDays)} disabled={loadingAlerts || savingAlerts} onValueChange={(value) => setAlerts((current) => ({ ...current, invoiceOverdueDays: Number(value) }))}>
              <SelectTrigger id="invoice-overdue-days" className="min-h-11"><SelectValue /></SelectTrigger>
              <SelectContent>{[7, 14, 30, 60].map((days) => <SelectItem key={days} value={String(days)}>{days} days</SelectItem>)}</SelectContent>
            </Select>
          </div>
          <div className="mt-3 rounded-xl border p-4">
            <div className="mb-3"><p className="text-sm font-semibold">Delivery channels</p><p className="mt-1 text-xs leading-5 text-muted-foreground">In-app notifications always remain available. Email and browser push are optional and disabled until you opt in.</p></div>
            <div className="flex items-start justify-between gap-4 rounded-xl px-2 py-3">
              <div className="flex min-w-0 items-start gap-3"><div className="rounded-lg bg-primary/10 p-2 text-primary"><Mail className="h-4 w-4" /></div><div className="min-w-0"><Label htmlFor="delivery-email-enabled" className="text-sm font-semibold">Email notifications</Label><p className="mt-1 break-all text-xs leading-5 text-muted-foreground">Send to your verified account email: {user?.email || "No sign-in email available"}. Email delivery requires a configured verified sender domain.</p>{user?.email && !user.emailVerified && <p className="mt-1 text-xs font-medium text-amber-600">Verify your account email before enabling delivery.</p>}</div></div>
              <Switch id="delivery-email-enabled" checked={alerts.deliveryEmailEnabled} disabled={loadingAlerts || savingAlerts || !user?.email || !user.emailVerified} onCheckedChange={(checked) => setAlerts((current) => ({ ...current, deliveryEmailEnabled: checked }))} aria-label="Enable email notifications" />
            </div>
            <div className="flex flex-col gap-3 rounded-xl px-2 py-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="flex min-w-0 items-start gap-3"><div className="rounded-lg bg-primary/10 p-2 text-primary"><Smartphone className="h-4 w-4" /></div><div className="min-w-0"><Label htmlFor="delivery-push-enabled" className="text-sm font-semibold">Browser push notifications</Label><p className="mt-1 text-xs leading-5 text-muted-foreground">Send push alerts to this browser after permission is granted and the device is registered. Lock-screen messages remain generic and do not reveal amounts or customer details.</p><div className="mt-2 flex flex-wrap gap-2"><Button type="button" variant="outline" size="sm" className="min-h-11" onClick={() => void pushNotifications.enableThisDevice().then(() => toast({ title: "This browser is registered", description: "Save your notification preferences to enable push delivery for future alerts." })).catch((error) => toast({ variant: "destructive", title: "Push registration failed", description: error instanceof Error ? error.message : "Try again." }))} disabled={pushNotifications.working}><Smartphone className="mr-1.5 h-4 w-4" />{pushNotifications.working ? "Registering…" : "Enable on this device"}</Button><Button type="button" variant="ghost" size="sm" className="min-h-11" onClick={() => void pushNotifications.removeThisDevice().then(() => toast({ title: "This device was removed", description: "It will no longer receive FinAI push notifications." })).catch((error) => toast({ variant: "destructive", title: "Could not remove device", description: error instanceof Error ? error.message : "Try again." }))} disabled={pushNotifications.working}>Remove this device</Button></div>{pushNotifications.error && <p role="alert" className="mt-2 text-xs text-destructive">{pushNotifications.error}</p>}</div></div>
              <Switch id="delivery-push-enabled" checked={alerts.deliveryPushEnabled} disabled={loadingAlerts || savingAlerts} onCheckedChange={(checked) => setAlerts((current) => ({ ...current, deliveryPushEnabled: checked }))} aria-label="Enable browser push notifications" />
            </div>
          </div>
          <div className="mt-3 flex items-start gap-2 rounded-xl border border-primary/15 bg-primary/[0.04] p-3 text-xs leading-5 text-muted-foreground"><Info className="mt-0.5 h-4 w-4 shrink-0 text-primary" /><p>Automated checks run daily at 8:00 AM East Africa Time; use Refresh alerts for an immediate check. Email requires a Resend API key and verified sender address configured by the administrator. Browser push requires a Firebase Web Push VAPID key. Failed deliveries retry automatically up to five attempts; delivery status appears on each notification.</p></div>
          <div className="flex justify-end border-t pt-4"><Button onClick={() => void saveAlerts()} disabled={loadingAlerts || savingAlerts}><Save className="h-4 w-4" />{savingAlerts ? "Saving alert preferences…" : "Save alert preferences"}</Button></div>
        </CardContent>
      </Card>
    </div>
  );
}
