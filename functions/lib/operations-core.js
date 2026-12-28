'use strict';
const MAX_MONEY = 1_000_000_000_000;
class OperationsError extends Error {
    constructor(message) { super(message); this.name = 'OperationsError'; }
}
function fail(message) { throw new OperationsError(message); }
function roundMoney(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > MAX_MONEY) {
        fail('A monetary calculation is invalid or exceeds the supported range.');
    }
    return Math.round((value + Number.EPSILON) * 100) / 100;
}
function allocateCents(weights, totalCents) {
    const clean = weights.map((value) => Math.max(0, Math.round(value)));
    const weightTotal = clean.reduce((sum, value) => sum + value, 0);
    if (!Number.isSafeInteger(totalCents) || totalCents < 0)
        fail('Allocation amount is invalid.');
    if (totalCents > weightTotal)
        fail('Allocation exceeds the available amount.');
    if (totalCents === 0 || weightTotal === 0)
        return clean.map(() => 0);
    const parts = clean.map((weight, index) => {
        const exact = totalCents * weight / weightTotal;
        const floor = Math.floor(exact);
        return { index, floor, remainder: exact - floor };
    });
    let remaining = totalCents - parts.reduce((sum, part) => sum + part.floor, 0);
    const ranked = [...parts].sort((a, b) => b.remainder - a.remainder || a.index - b.index);
    for (const part of ranked) {
        if (remaining <= 0)
            break;
        part.floor += 1;
        remaining -= 1;
    }
    const result = new Array(clean.length).fill(0);
    for (const part of parts)
        result[part.index] = part.floor;
    return result;
}
/**
 * Calculate the value of returned invoice lines after allocating the original
 * invoice discount and tax proportionally in integer cents. The caller still
 * validates returned quantity against all prior returns.
 */
function calculateReturnBreakdown(invoice, requestedItems, previousReturnItems = []) {
    if (!invoice || !Array.isArray(invoice.items) || !Array.isArray(requestedItems) || requestedItems.length < 1 || !Array.isArray(previousReturnItems)) {
        fail('Return invoice items are invalid.');
    }
    const getQuantity = (item) => {
        const value = Number(item.quantity);
        if (!Number.isFinite(value) || value <= 0)
            fail('Return quantity must be greater than zero.');
        return value;
    };
    const previousByProduct = new Map();
    for (const item of previousReturnItems) {
        const productId = String(item.productId ?? '');
        const quantity = getQuantity(item);
        if (!productId)
            fail('A previous return item has no product ID.');
        previousByProduct.set(productId, (previousByProduct.get(productId) || 0) + quantity);
    }
    const grossCents = invoice.items.map((item) => {
        const lineTotal = Number(item.total ?? (Number(item.quantity) * Number(item.unitPrice ?? item.unitCost)));
        if (!Number.isFinite(lineTotal) || lineTotal < 0)
            fail('Original invoice line value is invalid.');
        return Math.round(roundMoney(lineTotal) * 100);
    });
    const subtotalCents = grossCents.reduce((sum, cents) => sum + cents, 0);
    const discountCents = Math.round(roundMoney(Number(invoice.discount ?? 0)) * 100);
    if (discountCents > subtotalCents)
        fail('Original invoice discount exceeds its subtotal.');
    const discountAllocations = allocateCents(grossCents, discountCents);
    const netCents = grossCents.map((cents, index) => cents - discountAllocations[index]);
    const taxCents = Math.round(roundMoney(Number(invoice.tax ?? 0)) * 100);
    const taxAllocations = allocateCents(netCents, taxCents);
    const byProduct = new Map(invoice.items.map((item, index) => [String(item.productId), {
            item,
            netCents: netCents[index],
            taxCents: taxAllocations[index],
        }]));
    let returnNetCents = 0;
    let returnTaxCents = 0;
    const seen = new Set();
    for (const request of requestedItems) {
        const productId = String(request.productId ?? '');
        if (!productId || seen.has(productId))
            fail('Each returned product must appear only once.');
        seen.add(productId);
        const found = byProduct.get(productId);
        if (!found)
            fail('A returned product is not on the original invoice.');
        const requestedQuantity = getQuantity(request);
        const originalQuantity = Number(found.item.quantity);
        const previousQuantity = previousByProduct.get(productId) || 0;
        if (!Number.isFinite(originalQuantity) || originalQuantity <= 0 || previousQuantity + requestedQuantity > originalQuantity + 0.0000001) {
            fail('Return quantity exceeds the unreturned invoice quantity.');
        }
        // Calculate the incremental amount from cumulative returned quantity.
        // This ensures a full invoice returned in many small parts totals exactly
        // the original line value, without repeated-rounding gains or losses.
        const priorNet = Math.round(found.netCents * previousQuantity / originalQuantity);
        const cumulativeNet = Math.round(found.netCents * (previousQuantity + requestedQuantity) / originalQuantity);
        const priorTax = Math.round(found.taxCents * previousQuantity / originalQuantity);
        const cumulativeTax = Math.round(found.taxCents * (previousQuantity + requestedQuantity) / originalQuantity);
        returnNetCents += cumulativeNet - priorNet;
        returnTaxCents += cumulativeTax - priorTax;
    }
    const netAmount = roundMoney(returnNetCents / 100);
    const taxAmount = roundMoney(returnTaxCents / 100);
    return { netAmount, taxAmount, totalAmount: roundMoney(netAmount + taxAmount) };
}
function calculateReturnAmount(invoice, requestedItems) {
    return calculateReturnBreakdown(invoice, requestedItems).totalAmount;
}
/**
 * Split a return between cash refund and a credit note. Credit notes cannot
 * exceed the open invoice balance and refunds cannot exceed paid funds.
 */
function splitReturnCredit({ returnAmount, outstandingBalance, refundablePaidBalance, requestedRefundAmount = 0 }) {
    const total = roundMoney(Number(returnAmount));
    const outstanding = roundMoney(Number(outstandingBalance));
    const paid = roundMoney(Number(refundablePaidBalance));
    const refund = roundMoney(Number(requestedRefundAmount));
    if (total <= 0 || outstanding < 0 || paid < 0 || refund < 0 || refund > total)
        fail('Return settlement amounts are invalid.');
    if (refund > paid)
        fail('Refund cannot exceed the amount already paid on this invoice.');
    const creditNoteAmount = roundMoney(total - refund);
    if (creditNoteAmount > outstanding) {
        fail('The credit note exceeds the outstanding invoice balance. Refund the amount already paid instead.');
    }
    return { returnAmount: total, refundAmount: refund, creditNoteAmount };
}
function calculateCashSession({ openingFloat, signedEntries, closingCounted }) {
    const opening = roundMoney(Number(openingFloat));
    if (opening < 0 || !Array.isArray(signedEntries))
        fail('Cash session opening balance or ledger is invalid.');
    const netMovement = roundMoney(signedEntries.reduce((sum, entry) => {
        const amount = Number(entry.signedAmount);
        if (!Number.isFinite(amount))
            fail('Cash ledger contains an invalid entry.');
        return sum + amount;
    }, 0));
    const expectedClosing = roundMoney(opening + netMovement);
    const counted = closingCounted === undefined ? null : roundMoney(Number(closingCounted));
    if (counted !== null && counted < 0)
        fail('Counted cash cannot be negative.');
    return {
        openingFloat: opening,
        cashIn: roundMoney(signedEntries.reduce((sum, entry) => sum + Math.max(0, Number(entry.signedAmount)), 0)),
        cashOut: roundMoney(signedEntries.reduce((sum, entry) => sum + Math.max(0, -Number(entry.signedAmount)), 0)),
        expectedClosing,
        closingCounted: counted,
        variance: counted === null ? null : roundMoney(counted - expectedClosing),
    };
}
function calculateStatementReconciliation({ statementClosingBalance, periodEnd, entries, arithmeticVariance = 0, excludedLineCount = 0, unmatchedLineCount = 0 }) {
    const statementClose = roundMoney(Number(statementClosingBalance));
    const cutoff = new Date(periodEnd).getTime();
    if (!Number.isFinite(cutoff) || !Array.isArray(entries))
        fail('Statement period or cashbook entries are invalid.');
    if (Number(unmatchedLineCount) > 0)
        fail('All unmatched statement lines must be resolved before reconciliation.');
    const bookClosingBalance = roundMoney(entries.reduce((sum, entry) => {
        const effectiveAt = new Date(String(entry.effectiveAt ?? entry.createdAt ?? '')).getTime();
        const signedAmount = Number(entry.signedAmount);
        if (!Number.isFinite(signedAmount))
            fail('Cashbook contains an invalid signed amount.');
        return Number.isFinite(effectiveAt) && effectiveAt <= cutoff ? sum + signedAmount : sum;
    }, 0));
    const reconciliationVariance = roundMoney(statementClose - bookClosingBalance);
    const arithmeticDifference = roundMoney(Number(arithmeticVariance));
    if (Number(excludedLineCount) < 0 || !Number.isFinite(Number(excludedLineCount)))
        fail('Excluded statement line count is invalid.');
    const status = Math.abs(reconciliationVariance) <= 0.01 && Math.abs(arithmeticDifference) <= 0.01 && Number(excludedLineCount) === 0
        ? 'reconciled'
        : 'review';
    return { bookClosingBalance, reconciliationVariance, status };
}
function validateStatementMatch(line, source) {
    if (!line || !source)
        fail('Statement line or source transaction is missing.');
    if (line.status !== 'unmatched')
        fail('Only unmatched statement lines can be matched.');
    if (line.paymentMethod && source.paymentMethod && line.paymentMethod !== source.paymentMethod) {
        fail('Payment methods do not match.');
    }
    if (line.direction !== source.direction)
        fail('Statement and transaction directions do not match.');
    if (Math.abs(roundMoney(Number(line.amount)) - roundMoney(Number(source.amount))) > 0.01) {
        fail('Statement amount does not match the recorded transaction.');
    }
    const statementDate = new Date(line.postedAt).getTime();
    const sourceDate = new Date(source.createdAt).getTime();
    if (!Number.isFinite(statementDate) || !Number.isFinite(sourceDate))
        fail('Statement or transaction date is invalid.');
    const differenceDays = Math.abs(statementDate - sourceDate) / 86_400_000;
    if (differenceDays > 7)
        fail('Statement date is more than seven days from the recorded transaction.');
    return { matched: true, differenceDays };
}
module.exports = {
    OperationsError,
    roundMoney,
    allocateCents,
    calculateReturnAmount,
    calculateReturnBreakdown,
    splitReturnCredit,
    calculateCashSession,
    calculateStatementReconciliation,
    validateStatementMatch,
};
