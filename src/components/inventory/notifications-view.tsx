"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, AlertTriangle, ArrowRight, Bell, Check, CheckCheck, CircleCheck, Info, Mail, RefreshCw, Smartphone, TrendingUp } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import type { FinAINotification } from "@/hooks/use-notifications";

const PAGE_SIZE = 20;
const iconFor = (notification: FinAINotification) => {
  if (notification.severity === "critical") return AlertCircle;
  if (notification.severity === "warning") return AlertTriangle;
  if (notification.severity === "success") return CircleCheck;
  if (notification.type === "business-insight") return TrendingUp;
  return Info;
};

function dateFor(value: unknown): Date | null {
  let date: Date;
  if (value && typeof value === "object" && "toDate" in value && typeof (value as { toDate?: unknown }).toDate === "function") {
    date = (value as { toDate: () => Date }).toDate();
  } else date = new Date(value instanceof Date ? value.getTime() : value as string | number);
  return Number.isFinite(date.getTime()) ? date : null;
}

function relativeDate(value: unknown): string {
  const date = dateFor(value);
  if (!date) return "Date unavailable";
  const minutes = Math.max(0, Math.floor((Date.now() - date.getTime()) / 60_000));
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} day${days === 1 ? "" : "s"} ago`;
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
}

export default function NotificationsView({
  notifications,
  loading,
  error,
  unreadCount,
  refreshing,
  hasMore,
  loadingMore,
  onLoadMore,
  onMarkRead,
  onMarkAllRead,
  onRefresh,
  onRetryDelivery,
  onNavigate,
}: {
  notifications: FinAINotification[];
  loading: boolean;
  error: string | null;
  unreadCount: number;
  refreshing: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => Promise<number>;
  onMarkRead: (id: string, read?: boolean) => Promise<void>;
  onMarkAllRead: () => Promise<number>;
  onRefresh: () => Promise<{ createdCount: number; checkedAt: string }>;
  onRetryDelivery: (notificationId: string) => Promise<{ emailStatus: string; pushStatus: string }>;
  onNavigate: (view: string) => void;
}) {
  const { toast } = useToast();
  const [tab, setTab] = useState("all");
  const [page, setPage] = useState(1);
  const [workingId, setWorkingId] = useState<string | null>(null);
  const [bulkWorking, setBulkWorking] = useState(false);
  const [retryingDeliveryId, setRetryingDeliveryId] = useState<string | null>(null);
  const [filterQuery, setFilterQuery] = useState("");
  const refreshInFlightRef = useRef(false);
  const [refreshCooldownUntil, setRefreshCooldownUntil] = useState(0);
  const [refreshCooldownNow, setRefreshCooldownNow] = useState(Date.now());
  const refreshCooldownUntilRef = useRef(0);

  useEffect(() => {
    if (!refreshCooldownUntil) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setRefreshCooldownNow(now);
      if (now >= refreshCooldownUntil) {
        setRefreshCooldownUntil(0);
        window.clearInterval(timer);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [refreshCooldownUntil]);

  const refreshCooldownSeconds = Math.max(0, Math.ceil((refreshCooldownUntil - refreshCooldownNow) / 1000));
  const refreshCoolingDown = refreshCooldownSeconds > 0;

  const filtered = useMemo(() => {
    const needle = filterQuery.trim().toLocaleLowerCase();
    return notifications.filter((item) => {
      if (tab === "unread" && item.isRead) return false;
      if (tab === "read" && !item.isRead) return false;
      return !needle || `${item.title} ${item.message} ${item.type}`.toLocaleLowerCase().includes(needle);
    });
  }, [filterQuery, notifications, tab]);
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const visible = filtered.slice((Math.min(page, pageCount) - 1) * PAGE_SIZE, Math.min(page, pageCount) * PAGE_SIZE);

  const markOne = async (item: FinAINotification, read: boolean) => {
    setWorkingId(item.id);
    try { await onMarkRead(item.id, read); }
    catch (reason) { toast({ variant: "destructive", title: "Notification was not updated", description: reason instanceof Error ? reason.message : "Check your connection and try again." }); }
    finally { setWorkingId(null); }
  };
  const retryDelivery = async (item: FinAINotification) => {
    setRetryingDeliveryId(item.id);
    try {
      const result = await onRetryDelivery(item.id);
      toast({ title: "Delivery retry queued", description: `Email: ${result.emailStatus.replaceAll("-", " ")} · Push: ${result.pushStatus.replaceAll("-", " ")}.` });
    } catch (reason) {
      toast({ variant: "destructive", title: "Delivery could not be retried", description: reason instanceof Error ? reason.message : "Check the delivery setup and try again." });
    } finally { setRetryingDeliveryId(null); }
  };
  const markAll = async () => {
    setBulkWorking(true);
    try {
      const count = await onMarkAllRead();
      toast({ title: "Notifications updated", description: count ? `${count} notification${count === 1 ? "" : "s"} marked as read.` : "You have no unread notifications." });
    } catch (reason) {
      toast({ variant: "destructive", title: "Could not mark notifications as read", description: reason instanceof Error ? reason.message : "Try again." });
    } finally { setBulkWorking(false); }
  };
  const refresh = async () => {
    // A ref closes the same-tick gap before React applies the disabled state.
    if (refreshInFlightRef.current || refreshing || Date.now() < refreshCooldownUntilRef.current) return;
    refreshInFlightRef.current = true;
    try {
      const result = await onRefresh();
      toast({
        title: result.createdCount ? "Business alerts refreshed" : "Business signals are up to date",
        description: result.createdCount
          ? `${result.createdCount} new alerts generated.`
          : "No new alerts were found. Your latest business signals have been checked.",
      });
    } catch (reason) {
      const failure = reason as { message?: unknown; status?: unknown; code?: unknown; retryAfterSeconds?: unknown; retryAfterHeader?: unknown; previousRefreshSucceeded?: unknown };
      const message = typeof failure?.message === "string" ? failure.message : "";
      const status = Number(failure?.status);
      if (status === 429 || failure?.code === "resource-exhausted") {
        const structured = Number(failure.retryAfterSeconds);
        const header = typeof failure.retryAfterHeader === "string" ? Number(failure.retryAfterHeader) : NaN;
        const cooldownSeconds = Number.isFinite(structured) && structured > 0 ? Math.ceil(structured) : Number.isFinite(header) && header > 0 ? Math.ceil(header) : 1;
        const until = Date.now() + cooldownSeconds * 1000;
        refreshCooldownUntilRef.current = until;
        setRefreshCooldownNow(Date.now());
        setRefreshCooldownUntil(until);
        toast({ title: "Please wait before refreshing again", description: `${failure.previousRefreshSucceeded === true ? "Your previous refresh was completed recently." : "The refresh service is temporarily limiting requests."} You can refresh again in ${cooldownSeconds} seconds.` });
      } else if (status === 401 || failure?.code === "unauthenticated") {
        toast({ variant: "destructive", title: "Could not refresh alerts", description: "Your session has expired. Please sign in again." });
      } else if (status === 403 || failure?.code === "permission-denied") {
        toast({ variant: "destructive", title: "Could not refresh alerts", description: "You do not have permission to refresh alerts for this workspace." });
      } else if (status === 500) {
        toast({ variant: "destructive", title: "Could not refresh alerts", description: "Business alerts could not be refreshed. Please retry." });
      } else if (failure instanceof TypeError || /network|connect|fetch/i.test(message)) {
        toast({ variant: "destructive", title: "Could not refresh alerts", description: "Unable to connect to FinAI. Check your internet connection." });
      } else {
        toast({ variant: "destructive", title: "Could not refresh alerts", description: message || "Business alerts could not be refreshed. Please retry." });
      }
    } finally {
      refreshInFlightRef.current = false;
    }
  };
  const loadOlder = async () => {
    try {
      const count = await onLoadMore();
      if (!count) toast({ title: "You're all caught up", description: "There are no older notifications to load." });
    } catch (reason) {
      toast({ variant: "destructive", title: "Could not load older notifications", description: reason instanceof Error ? reason.message : "Check your connection and try again." });
    }
  };

  return <div className="mx-auto max-w-5xl space-y-6">
    <section className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div className="space-y-1">
        <p className="text-xs font-semibold uppercase tracking-[.16em] text-primary">Workspace activity</p>
        <h2 className="font-headline text-2xl font-bold tracking-tight sm:text-3xl">Notifications</h2>
        <p className="text-sm leading-6 text-muted-foreground">Business alerts, activity updates and useful operating insights.</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" className="min-h-11" onClick={() => void refresh()} disabled={refreshInFlightRef.current || refreshing || loading || refreshCoolingDown}>
          <RefreshCw className={`mr-2 h-4 w-4 ${refreshing ? "animate-spin" : ""}`} />{refreshing ? "Checking…" : refreshCoolingDown ? `Wait ${refreshCooldownSeconds}s` : "Refresh alerts"}
        </Button>
        <Button className="min-h-11" onClick={() => void markAll()} disabled={!unreadCount || bulkWorking}>
          <CheckCheck className="mr-2 h-4 w-4" />{bulkWorking ? "Updating…" : "Mark all read"}
        </Button>
      </div>
    </section>

    <div className="grid gap-3 sm:grid-cols-3">
      <Card className="rounded-2xl"><CardContent className="flex items-center gap-3 p-4"><div className="rounded-xl bg-primary/10 p-2.5 text-primary"><Bell className="h-5 w-5" /></div><div><p className="text-2xl font-bold tabular-nums">{notifications.length}</p><p className="text-xs text-muted-foreground">Loaded notifications</p></div></CardContent></Card>
      <Card className="rounded-2xl"><CardContent className="flex items-center gap-3 p-4"><div className="rounded-xl bg-amber-500/10 p-2.5 text-amber-600"><AlertTriangle className="h-5 w-5" /></div><div><p className="text-2xl font-bold tabular-nums">{unreadCount}</p><p className="text-xs text-muted-foreground">Unread</p></div></CardContent></Card>
      <Card className="rounded-2xl"><CardContent className="flex items-center gap-3 p-4"><div className="rounded-xl bg-emerald-500/10 p-2.5 text-emerald-600"><TrendingUp className="h-5 w-5" /></div><div><p className="text-2xl font-bold tabular-nums">{notifications.filter((item) => item.type === "business-insight").length}</p><p className="text-xs text-muted-foreground">Business insights</p></div></CardContent></Card>
    </div>

    <Card className="rounded-2xl">
      <CardHeader className="gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div><CardTitle>Notification history</CardTitle><CardDescription>Search, filter and browse your full business notification history. Older records load in batches to keep the workspace responsive.</CardDescription></div>
        <input aria-label="Search notifications" value={filterQuery} onChange={(event) => { setFilterQuery(event.target.value); setPage(1); }} placeholder="Search notifications…" className="h-11 w-full rounded-xl border bg-background px-3 text-sm outline-none ring-offset-background placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring sm:max-w-xs" />
      </CardHeader>
      <CardContent className="space-y-4">
        {error && <div role="alert" className="rounded-xl border border-destructive/25 bg-destructive/5 p-3 text-sm text-destructive">{error}</div>}
        <Tabs value={tab} onValueChange={(value) => { setTab(value); setPage(1); }}>
          <TabsList className="grid h-auto w-full grid-cols-3 sm:w-[360px]">
            <TabsTrigger className="min-h-10" value="all">All ({notifications.length})</TabsTrigger>
            <TabsTrigger className="min-h-10" value="unread">Unread ({unreadCount})</TabsTrigger>
            <TabsTrigger className="min-h-10" value="read">Read</TabsTrigger>
          </TabsList>
          <TabsContent value={tab} className="mt-4 space-y-3">
            {loading ? <div className="py-12 text-center text-sm text-muted-foreground">Loading notification history…</div>
              : visible.length ? visible.map((item) => {
                const Icon = iconFor(item);
                const canNavigate = Boolean(item.actionView);
                return <article key={item.id} className={`rounded-2xl border p-4 transition-colors ${item.isRead ? "bg-card" : "border-primary/25 bg-primary/[0.035]"}`}>
                  <div className="flex items-start gap-3">
                    <div className={`mt-0.5 rounded-xl p-2.5 ${item.severity === "critical" ? "bg-destructive/10 text-destructive" : item.severity === "warning" ? "bg-amber-500/10 text-amber-600" : item.severity === "success" ? "bg-emerald-500/10 text-emerald-600" : "bg-primary/10 text-primary"}`}><Icon className="h-5 w-5" /></div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2"><h3 className="font-semibold">{item.title}</h3>{!item.isRead && <Badge variant="secondary">New</Badge>}<span className="ml-auto text-xs text-muted-foreground">{relativeDate(item.createdAt)}</span></div>
                      <p className="mt-1 text-sm leading-6 text-muted-foreground">{item.message}</p>
                      {item.delivery && <div className="mt-3 flex flex-wrap items-center gap-2" aria-label="Notification delivery status">
                        <span className="text-[11px] font-medium text-muted-foreground">Delivery</span>
                        <Badge variant={["sent", "delivered"].includes(String(item.delivery.email?.status)) ? "secondary" : "outline"} className="gap-1"><Mail className="h-3 w-3"/>Email · {String(item.delivery.email?.status ?? "not queued").replaceAll("-", " ")}</Badge>
                        <Badge variant={item.delivery.push?.status === "sent" ? "secondary" : "outline"} className="gap-1"><Smartphone className="h-3 w-3"/>Push · {String(item.delivery.push?.status ?? "not queued").replaceAll("-", " ")}</Badge>
                      </div>}
                      <div className="mt-3 flex flex-wrap gap-2">
                        {canNavigate && <Button variant="outline" size="sm" className="min-h-11" onClick={() => { if (!item.isRead) void markOne(item, true); onNavigate(item.actionView!); }}>View details <ArrowRight className="ml-1 h-3.5 w-3.5" /></Button>}
                        <Button variant="ghost" size="sm" className="min-h-11" disabled={workingId === item.id} onClick={() => void markOne(item, !item.isRead)}>
                          {item.isRead ? <><Bell className="mr-1.5 h-3.5 w-3.5" />Mark unread</> : <><Check className="mr-1.5 h-3.5 w-3.5" />Mark read</>}
                        </Button>
                        {item.delivery && [item.delivery.email?.status, item.delivery.push?.status].some((status) => ["failed", "retrying", "not-configured", "no-device"].includes(String(status))) && <Button variant="ghost" size="sm" className="min-h-11" disabled={retryingDeliveryId === item.id} onClick={() => void retryDelivery(item)}><RefreshCw className="mr-1.5 h-3.5 w-3.5"/>{retryingDeliveryId === item.id ? "Retrying…" : "Retry delivery"}</Button>}
                      </div>
                    </div>
                  </div>
                </article>;
              }) : <div className="rounded-xl border border-dashed py-12 text-center"><Bell className="mx-auto h-8 w-8 text-muted-foreground/50" /><p className="mt-3 text-sm font-medium">No notifications here</p><p className="mt-1 text-xs text-muted-foreground">Try another filter or refresh business alerts.</p></div>}
            {filtered.length > PAGE_SIZE && <div className="flex items-center justify-between border-t pt-3"><p className="text-xs text-muted-foreground">Page {Math.min(page, pageCount)} of {pageCount} · {filtered.length} loaded results</p><div className="flex gap-2"><Button variant="outline" size="sm" className="min-h-10" disabled={page <= 1} onClick={() => setPage((value) => value - 1)}>Previous</Button><Button variant="outline" size="sm" className="min-h-10" disabled={page >= pageCount} onClick={() => setPage((value) => value + 1)}>Next</Button></div></div>}
            {hasMore && <div className="flex justify-center border-t pt-4"><Button variant="outline" className="min-h-11" onClick={() => void loadOlder()} disabled={loadingMore}>{loadingMore ? "Loading older notifications…" : "Load older notifications"}</Button></div>}
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  </div>;
}
