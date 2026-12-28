"use strict";
const DAY_MS = 24 * 60 * 60 * 1000;
function toMillis(value) {
    if (value && typeof value === 'object' && typeof value.toMillis === 'function')
        return value.toMillis();
    if (value && typeof value === 'object' && typeof value.toDate === 'function')
        return value.toDate().getTime();
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value))
        return Date.parse(`${value}T12:00:00.000Z`);
    if (value instanceof Date)
        return value.getTime();
    if (typeof value === 'number')
        return value;
    return Date.parse(String(value ?? ''));
}
function median(values) {
    if (!values.length)
        return 0;
    const ordered = [...values].sort((a, b) => a - b);
    const middle = Math.floor(ordered.length / 2);
    return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
}
function normalizeCategory(value) {
    const normalized = String(value ?? 'Uncategorised').trim().toLocaleLowerCase();
    return normalized || 'uncategorised';
}
/**
 * Flags recent expenses only when there is enough comparable history in the
 * same category. The robust median/MAD baseline avoids a single old outlier
 * distorting the normal spend level.
 *
 * @param {Array<Record<string, any>>} expenses
 * @param {Date|number} now
 * @param {{recentDays?: number, historyDays?: number, minimumSamples?: number, multiplier?: number}} options
 */
function evaluateUnusualExpenses(expenses, now = Date.now(), options = {}) {
    const nowMs = toMillis(now);
    const recentDays = Math.max(1, Number(options.recentDays ?? 7));
    const historyDays = Math.max(recentDays + 1, Number(options.historyDays ?? 90));
    const minimumSamples = Math.max(3, Number(options.minimumSamples ?? 4));
    const multiplier = Math.max(1.5, Number(options.multiplier ?? 2));
    const recentStart = nowMs - recentDays * DAY_MS;
    const historyStart = nowMs - historyDays * DAY_MS;
    const valid = (Array.isArray(expenses) ? expenses : []).filter((row) => {
        if (!row || row.voided === true || row.reversedAt)
            return false;
        const amount = Number(row.amount);
        const at = toMillis(row.date ?? row.createdAt);
        return Number.isFinite(amount) && amount > 0 && Number.isFinite(at) && at <= nowMs;
    });
    const baselineByCategory = new Map();
    for (const row of valid) {
        const at = toMillis(row.date ?? row.createdAt);
        if (at < historyStart || at >= recentStart)
            continue;
        const key = normalizeCategory(row.category);
        const values = baselineByCategory.get(key) ?? [];
        values.push(Number(row.amount));
        baselineByCategory.set(key, values);
    }
    const results = [];
    for (const row of valid) {
        const at = toMillis(row.date ?? row.createdAt);
        if (at < recentStart || at > nowMs)
            continue;
        const categoryKey = normalizeCategory(row.category);
        const baseline = baselineByCategory.get(categoryKey) ?? [];
        if (baseline.length < minimumSamples)
            continue;
        const normalAmount = median(baseline);
        if (!(normalAmount > 0))
            continue;
        const deviations = baseline.map((value) => Math.abs(value - normalAmount));
        const mad = median(deviations);
        const amount = Number(row.amount);
        const absoluteDelta = amount - normalAmount;
        const threshold = Math.max(normalAmount * (multiplier - 1), 3 * mad);
        if (amount < normalAmount * multiplier || absoluteDelta < threshold)
            continue;
        results.push({
            expenseId: String(row.id ?? ''),
            category: String(row.category ?? 'Uncategorised'),
            amount,
            baselineMedian: normalAmount,
            sampleSize: baseline.length,
            ratio: amount / normalAmount,
            createdAt: new Date(at).toISOString(),
        });
    }
    return results.sort((a, b) => b.amount - a.amount);
}
/**
 * Estimates cash runway using the net movement on active accounts over the
 * last 30 days. It is a warning indicator, not a cashflow forecast or promise.
 *
 * @param {Array<Record<string, any>>} accounts
 * @param {Array<Record<string, any>>} entries
 * @param {Date|number} now
 * @param {{historyDays?: number, warningDays?: number, criticalDays?: number, currency?: string}} options
 */
function evaluateCashflowWarning(accounts, entries, now = Date.now(), options = {}) {
    const nowMs = toMillis(now);
    const historyDays = Math.max(7, Number(options.historyDays ?? 30));
    const warningDays = Math.max(1, Number(options.warningDays ?? 14));
    const criticalDays = Math.min(warningDays, Math.max(1, Number(options.criticalDays ?? 7)));
    const activeAccounts = (Array.isArray(accounts) ? accounts : []).filter((account) => account && account.isActive !== false && ['cash', 'mpesa', 'bank'].includes(String(account.type))
        && (!options.currency || account.currency === options.currency));
    if (!activeAccounts.length)
        return null;
    const accountIds = new Set(activeAccounts.map((account) => String(account.id ?? '')));
    const liquidity = activeAccounts.reduce((sum, account) => {
        const balance = Number(account.currentBalance ?? 0);
        return sum + (Number.isFinite(balance) ? balance : 0);
    }, 0);
    const start = nowMs - historyDays * DAY_MS;
    let netMovement = 0;
    let observedEntries = 0;
    for (const entry of Array.isArray(entries) ? entries : []) {
        if (!entry || !accountIds.has(String(entry.accountId ?? '')))
            continue;
        const at = toMillis(entry.effectiveAt ?? entry.createdAt);
        if (!Number.isFinite(at) || at < start || at > nowMs)
            continue;
        let signed = Number(entry.signedAmount);
        if (!Number.isFinite(signed)) {
            const amount = Number(entry.amount);
            if (!Number.isFinite(amount))
                continue;
            signed = entry.direction === 'in' ? amount : -amount;
        }
        netMovement += signed;
        observedEntries += 1;
    }
    const dailyNetBurn = Math.max(0, -netMovement / historyDays);
    const runwayDays = dailyNetBurn > 0 ? liquidity / dailyNetBurn : Number.POSITIVE_INFINITY;
    const projectedBalance = liquidity - dailyNetBurn * warningDays;
    const negativeBalance = liquidity < -0.009;
    const atRisk = negativeBalance || (dailyNetBurn > 0 && runwayDays <= warningDays);
    if (!atRisk)
        return null;
    const severity = negativeBalance || (Number.isFinite(runwayDays) && runwayDays <= criticalDays) ? 'critical' : 'warning';
    return {
        severity,
        liquidity,
        netMovement,
        dailyNetBurn,
        runwayDays: Number.isFinite(runwayDays) ? Math.max(0, runwayDays) : null,
        projectedBalance,
        historyDays,
        observedEntries,
        negativeBalance,
    };
}
/**
 * Compares current and previous 30-day gross margin using saved unit-cost
 * snapshots. Returns occurring in each window reduce both sales and COGS.
 *
 * @param {Array<Record<string, any>>} sales
 * @param {Array<Record<string, any>>} returns
 * @param {Date|number} now
 * @param {{periodDays?: number, marginDropPoints?: number}} options
 */
function evaluateGrossMarginTrend(sales, returns, now = Date.now(), options = {}) {
    const nowMs = toMillis(now);
    const periodDays = Math.max(7, Number(options.periodDays ?? 30));
    const dropPoints = Math.max(1, Number(options.marginDropPoints ?? 5));
    const currentStart = nowMs - periodDays * DAY_MS;
    const previousStart = currentStart - periodDays * DAY_MS;
    const buckets = {
        current: { revenue: 0, cogs: 0, saleCount: 0, returnCount: 0 },
        previous: { revenue: 0, cogs: 0, saleCount: 0, returnCount: 0 },
    };
    for (const sale of Array.isArray(sales) ? sales : []) {
        if (!sale || sale.reversedAt)
            continue;
        const at = toMillis(sale.createdAt);
        if (!Number.isFinite(at) || at < previousStart || at > nowMs)
            continue;
        const bucket = at >= currentStart ? buckets.current : buckets.previous;
        const gross = Number(sale.total) - Number(sale.tax ?? 0);
        if (!Number.isFinite(gross) || gross <= 0)
            continue;
        let cost = 0;
        for (const item of Array.isArray(sale.items) ? sale.items : []) {
            const quantity = Number(item.quantity);
            const unitCost = Number(item.unitCost);
            if (Number.isFinite(quantity) && quantity > 0 && Number.isFinite(unitCost) && unitCost >= 0)
                cost += quantity * unitCost;
        }
        bucket.revenue += gross;
        bucket.cogs += cost;
        bucket.saleCount += 1;
    }
    for (const item of Array.isArray(returns) ? returns : []) {
        if (!item)
            continue;
        const at = toMillis(item.createdAt);
        if (!Number.isFinite(at) || at < previousStart || at > nowMs)
            continue;
        const bucket = at >= currentStart ? buckets.current : buckets.previous;
        const returnedRevenue = Number(item.returnNetAmount ?? item.returnAmount ?? 0);
        const returnedCost = Number(item.costOfGoodsReturned ?? 0);
        if (Number.isFinite(returnedRevenue) && returnedRevenue > 0)
            bucket.revenue -= returnedRevenue;
        if (Number.isFinite(returnedCost) && returnedCost > 0)
            bucket.cogs -= returnedCost;
        bucket.returnCount += 1;
    }
    const current = buckets.current;
    const previous = buckets.previous;
    if (current.revenue <= 0 || previous.revenue <= 0 || current.saleCount === 0 || previous.saleCount === 0)
        return null;
    const currentMargin = ((current.revenue - current.cogs) / current.revenue) * 100;
    const previousMargin = ((previous.revenue - previous.cogs) / previous.revenue) * 100;
    const changePoints = currentMargin - previousMargin;
    if (!Number.isFinite(changePoints) || changePoints > -dropPoints)
        return null;
    return {
        currentMargin,
        previousMargin,
        changePoints,
        currentRevenue: current.revenue,
        previousRevenue: previous.revenue,
        currentGrossProfit: current.revenue - current.cogs,
        previousGrossProfit: previous.revenue - previous.cogs,
        periodDays,
    };
}
module.exports = {
    evaluateUnusualExpenses,
    evaluateCashflowWarning,
    evaluateGrossMarginTrend,
};
