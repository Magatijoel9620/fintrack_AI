'use strict';
const DAY_MS = 24 * 60 * 60 * 1000;
function toMillis(value) {
    if (value instanceof Date)
        return value.getTime();
    if (value && typeof value === 'object' && typeof value.toDate === 'function') {
        const date = value.toDate();
        return date instanceof Date ? date.getTime() : Number.NaN;
    }
    if (typeof value === 'number')
        return value;
    if (typeof value === 'string')
        return Date.parse(value);
    return Number.NaN;
}
function compareDate(a, b) {
    const left = toMillis(a.createdAt);
    const right = toMillis(b.createdAt);
    return (Number.isFinite(left) ? left : 0) - (Number.isFinite(right) ? right : 0)
        || String(a.id || '').localeCompare(String(b.id || ''));
}
/**
 * Mirrors FinAI's FIFO invoice allocation rules for reminder calculations.
 * Upfront invoice payments, explicit allocations, legacy FIFO payments and
 * invoice-specific credit notes are all replayed in effective chronological order.
 */
function calculateInvoiceBalancesForAlerts(transactionRecords, paymentRecords, partyType, creditNotes = [], asOf = Date.now(), includeSettled = false) {
    if (!Array.isArray(transactionRecords) || !Array.isArray(paymentRecords) || !Array.isArray(creditNotes)) {
        throw new TypeError('Invoice history is invalid.');
    }
    if (partyType !== 'customer' && partyType !== 'supplier')
        throw new TypeError('Account party type is invalid.');
    const partyField = partyType === 'customer' ? 'customerId' : 'supplierId';
    const cutoff = toMillis(asOf);
    const throughCutoff = (record) => {
        const timestamp = toMillis(record?.createdAt);
        return !Number.isFinite(cutoff) || (Number.isFinite(timestamp) && timestamp <= cutoff);
    };
    const invoices = transactionRecords
        .filter((record) => record && !record.reversedAt && typeof record.id === 'string'
        && typeof record[partyField] === 'string' && throughCutoff(record))
        .map((record) => {
        const total = Number(record.total);
        const upfront = Number(record.amountPaid ?? 0);
        if (!Number.isFinite(total) || total < 0 || !Number.isFinite(upfront) || upfront < 0 || upfront > total)
            return null;
        return {
            invoiceId: record.id,
            invoiceNumber: typeof record.invoiceNumber === 'string' ? record.invoiceNumber : record.id,
            partyId: record[partyField],
            createdAt: record.createdAt,
            dueDate: record.dueDate,
            balanceCents: Math.max(0, Math.round((total - upfront) * 100)),
        };
    })
        .filter(Boolean)
        .sort(compareDate);
    const byId = new Map(invoices.map((invoice) => [invoice.invoiceId, invoice]));
    const events = [
        ...paymentRecords.filter((payment) => payment?.partyType === partyType && throughCutoff(payment))
            .map((record) => ({ ...record, __kind: 'payment' })),
        ...creditNotes.filter((note) => note?.partyType === partyType && throughCutoff(note))
            .map((record) => ({ ...record, __kind: 'credit' })),
    ].sort(compareDate);
    const applyFifo = (cents, partyId, paymentTime) => {
        let remaining = cents;
        for (const invoice of invoices) {
            if (remaining <= 0)
                break;
            if (invoice.partyId !== partyId)
                continue;
            const invoiceTime = toMillis(invoice.createdAt);
            if (Number.isFinite(paymentTime) && Number.isFinite(invoiceTime) && invoiceTime > paymentTime)
                continue;
            const applied = Math.min(invoice.balanceCents, remaining);
            invoice.balanceCents -= applied;
            remaining -= applied;
        }
        return remaining;
    };
    for (const event of events) {
        const eventTime = toMillis(event.createdAt);
        if (event.__kind === 'credit') {
            const invoice = byId.get(event.invoiceId);
            const amount = Number(event.amount);
            if (!invoice || invoice.partyId !== event.partyId || !Number.isFinite(amount) || amount <= 0)
                continue;
            const cents = Math.round(amount * 100);
            invoice.balanceCents -= Math.min(invoice.balanceCents, cents);
            continue;
        }
        const amount = Number(event.amount);
        if (!Number.isFinite(amount) || amount <= 0)
            continue;
        let remaining = Math.round(amount * 100);
        if (Array.isArray(event.allocations) && event.allocations.length) {
            for (const allocation of event.allocations) {
                if (remaining <= 0)
                    break;
                const invoice = byId.get(allocation?.invoiceId);
                if (!invoice || invoice.partyId !== event.partyId)
                    continue;
                const invoiceTime = toMillis(invoice.createdAt);
                if (Number.isFinite(eventTime) && Number.isFinite(invoiceTime) && invoiceTime > eventTime)
                    continue;
                const requested = Number(allocation.amount);
                if (!Number.isFinite(requested) || requested <= 0)
                    continue;
                const applied = Math.min(invoice.balanceCents, Math.round(requested * 100), remaining);
                invoice.balanceCents -= applied;
                remaining -= applied;
            }
        }
        if (remaining > 0)
            applyFifo(remaining, event.partyId, eventTime);
    }
    return invoices.map((invoice) => ({ ...invoice, balance: invoice.balanceCents / 100 }))
        .filter((invoice) => includeSettled || invoice.balance > 0.000001);
}
function shouldNotifyForAlertState(state, active, periodKey) {
    if (!active)
        return false;
    if (periodKey)
        return state?.lastTriggeredPeriod !== periodKey;
    return state?.active !== true;
}
function invoiceDueTimestamp(invoice, overdueAfterDays = 30) {
    if (typeof invoice.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(invoice.dueDate)) {
        return new Date(`${invoice.dueDate}T23:59:59.999+03:00`).getTime();
    }
    if (invoice.dueDate)
        return toMillis(invoice.dueDate);
    const created = toMillis(invoice.createdAt);
    return Number.isFinite(created) ? created + overdueAfterDays * DAY_MS : Number.NaN;
}
function evaluateBudgetThresholds(expenses, budget, now = Date.now()) {
    const totalBudget = Number(budget);
    if (!Number.isFinite(totalBudget) || totalBudget <= 0)
        return [];
    const date = new Date(now);
    const month = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit' }).format(date);
    const usage = expenses.reduce((sum, expense) => {
        if (!expense || expense.voided === true)
            return sum;
        const amount = Number(expense.amount);
        if (!Number.isFinite(amount) || amount <= 0 || typeof expense.date !== 'string' || !expense.date.startsWith(month))
            return sum;
        return sum + amount;
    }, 0);
    const percentage = usage / totalBudget * 100;
    return [80, 100].filter((threshold) => percentage >= threshold)
        .map((threshold) => ({ threshold, usage: Math.round((usage + Number.EPSILON) * 100) / 100, budget: totalBudget, percentage, month }));
}
function evaluateSubscriptionExpiry(subscription, now = Date.now()) {
    if (!subscription || typeof subscription !== 'object')
        return [];
    if (['past_due', 'suspended', 'expired'].includes(subscription.status)) {
        return [{ kind: 'status', status: subscription.status, key: `subscription-status:${subscription.status}` }];
    }
    const endValue = subscription.status === 'trialing'
        ? subscription.trialEndsAt
        : subscription.currentPeriodEnd;
    const end = toMillis(endValue);
    if (!Number.isFinite(end))
        return [];
    const daysRemaining = Math.ceil((end - now) / DAY_MS);
    if (daysRemaining <= 0)
        return [{ kind: 'expired', end, daysRemaining, key: `subscription-expired:${end}` }];
    // Emit only the closest unhandled milestone. If the daily job was offline
    // for a few days, send one catch-up reminder rather than 2–3 at once.
    const threshold = [7, 3, 1].filter((days) => daysRemaining <= days).sort((a, b) => a - b)[0];
    return threshold ? [{ kind: 'warning', threshold, end, daysRemaining, key: `subscription-expiry:${end}:${threshold}` }] : [];
}
function compareSalesPeriods(sales, salesReturns, now = Date.now()) {
    const currentStart = now - 7 * DAY_MS;
    const previousStart = now - 14 * DAY_MS;
    const salesValue = (records, start, end) => records.reduce((sum, sale) => {
        const time = toMillis(sale.createdAt);
        if (!Number.isFinite(time) || time < start || time >= end || sale.reversedAt)
            return sum;
        const amount = Number(sale.total) - Number(sale.tax || 0);
        return sum + (Number.isFinite(amount) ? Math.max(0, amount) : 0);
    }, 0);
    const returnsValue = (records, start, end) => records.reduce((sum, record) => {
        const time = toMillis(record.createdAt);
        const amount = Number(record.returnNetAmount ?? record.returnAmount ?? 0);
        if (!Number.isFinite(time) || time < start || time >= end || !Number.isFinite(amount) || amount <= 0)
            return sum;
        return sum + amount;
    }, 0);
    const current = Math.max(0, salesValue(sales, currentStart, now) - returnsValue(salesReturns, currentStart, now));
    const previous = Math.max(0, salesValue(sales, previousStart, currentStart) - returnsValue(salesReturns, previousStart, currentStart));
    if (previous <= 0)
        return { current, previous, changePercent: null, direction: 'insufficient-baseline' };
    const changePercent = (current - previous) / previous * 100;
    return {
        current: Math.round(current * 100) / 100,
        previous: Math.round(previous * 100) / 100,
        changePercent: Math.round(changePercent * 10) / 10,
        direction: changePercent <= -25 ? 'down' : changePercent >= 25 ? 'up' : 'stable',
    };
}
module.exports = {
    DAY_MS,
    toMillis,
    calculateInvoiceBalancesForAlerts,
    shouldNotifyForAlertState,
    invoiceDueTimestamp,
    evaluateBudgetThresholds,
    evaluateSubscriptionExpiry,
    compareSalesPeriods,
};
