'use strict';
const MAX_MONEY = 1_000_000_000_000;
const MAX_QUANTITY = 1_000_000_000;
const MAX_LINE_ITEMS = 100;
const PAYMENT_METHODS = new Set(['cash', 'mpesa', 'card', 'credit', 'other']);
const PRODUCT_UNITS = new Set(['pcs', 'kg', 'g', 'litres', 'boxes', 'cartons', 'dozens', 'metres']);
const FRACTIONAL_UNITS = new Set(['kg', 'g', 'litres', 'metres']);
class IntegrityError extends Error {
    constructor(message) { super(message); this.name = 'IntegrityError'; }
}
function fail(message) { throw new IntegrityError(message); }
function finiteNumber(value, label, min = 0, max = MAX_MONEY) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
        fail(`${label} must be a finite number between ${min} and ${max}.`);
    }
    return value;
}
function roundMoney(value) {
    if (!Number.isFinite(value) || Math.abs(value) > MAX_MONEY)
        fail('A monetary calculation exceeds the supported range.');
    return Math.round((value + Number.EPSILON) * 100) / 100;
}
function roundUnitValue(value) {
    if (!Number.isFinite(value) || Math.abs(value) > MAX_MONEY)
        fail('A unit price exceeds the supported range.');
    return Math.round((value + Number.EPSILON) * 10_000) / 10_000;
}
function roundUnitPrice(value) { return roundUnitValue(value); }
function roundUnitCost(value) { return roundUnitValue(value); }
function roundQuantity(value) {
    if (!Number.isFinite(value) || Math.abs(value) > MAX_QUANTITY)
        fail('A stock quantity exceeds the supported range.');
    return Math.round((value + Number.EPSILON) * 1000) / 1000;
}
function assertId(value, label = 'Record ID') {
    if (typeof value !== 'string' || value.length < 1 || value.length > 128 || !/^[A-Za-z0-9_-]+$/.test(value)) {
        fail(`${label} is invalid.`);
    }
    return value;
}
function assertText(value, label, max = 160, required = true) {
    if (typeof value !== 'string') {
        if (!required && (value === undefined || value === null || value === ''))
            return undefined;
        fail(`${label} is required.`);
    }
    const clean = value.trim();
    if ((!clean && required) || clean.length > max)
        fail(`${label} must contain between ${required ? 1 : 0} and ${max} characters.`);
    return clean || undefined;
}
function validatePaymentMethod(value) {
    if (typeof value !== 'string' || !PAYMENT_METHODS.has(value))
        fail('Payment method is invalid.');
    return value;
}
function validateUnit(unit) {
    if (typeof unit !== 'string' || !PRODUCT_UNITS.has(unit))
        fail('Product unit is invalid.');
    return unit;
}
function validateUnitQuantity(value, unit, label = 'Quantity', allowZero = false) {
    validateUnit(unit);
    const quantity = finiteNumber(value, label, allowZero ? 0 : Number.MIN_VALUE, MAX_QUANTITY);
    const normalized = roundQuantity(quantity);
    if (Math.abs(quantity - normalized) > 0.0000001)
        fail(`${label} supports a maximum of three decimal places.`);
    if (!FRACTIONAL_UNITS.has(unit) && !Number.isInteger(normalized))
        fail(`${label} must be a whole number for ${unit}.`);
    return normalized;
}
/** Calculate line totals from authoritative unit prices/costs at four decimals. */
function calculateTotals({ items, priceField, discount = 0, taxRate = 0, amountPaid = 0 }) {
    if (!Array.isArray(items) || items.length < 1 || items.length > MAX_LINE_ITEMS) {
        fail(`A transaction must contain between 1 and ${MAX_LINE_ITEMS} items.`);
    }
    if (!['unitPrice', 'unitCost'].includes(priceField))
        fail('Transaction price field is invalid.');
    const normalizedItems = items.map((item, index) => {
        if (!item || typeof item !== 'object')
            fail(`Item ${index + 1} is invalid.`);
        const productId = assertId(item.productId, `Item ${index + 1} product`);
        const quantity = finiteNumber(item.quantity, `Item ${index + 1} quantity`, Number.MIN_VALUE, MAX_QUANTITY);
        const unitValue = roundUnitValue(finiteNumber(item[priceField], `Item ${index + 1} ${priceField}`));
        const total = roundMoney(quantity * unitValue);
        return { productId, quantity, [priceField]: unitValue, total };
    });
    const subtotal = roundMoney(normalizedItems.reduce((sum, item) => sum + item.total, 0));
    const normalizedDiscount = roundMoney(finiteNumber(discount, 'Discount'));
    if (normalizedDiscount > subtotal)
        fail('Discount cannot exceed the transaction subtotal.');
    const normalizedTaxRate = finiteNumber(taxRate, 'Tax rate', 0, 100);
    const taxableAmount = roundMoney(subtotal - normalizedDiscount);
    const tax = roundMoney(taxableAmount * normalizedTaxRate / 100);
    const total = roundMoney(taxableAmount + tax);
    const normalizedAmountPaid = roundMoney(finiteNumber(amountPaid, 'Amount paid'));
    if (normalizedAmountPaid > total)
        fail('Amount paid cannot exceed the transaction total.');
    return {
        items: normalizedItems,
        subtotal,
        discount: normalizedDiscount,
        taxRate: normalizedTaxRate,
        tax,
        total,
        amountPaid: normalizedAmountPaid,
        balance: roundMoney(total - normalizedAmountPaid),
    };
}
/**
 * Allocate an invoice discount proportionally in integer cents using the
 * largest-remainder method. Every line stays within its gross line value and
 * the allocated cents always sum exactly to the invoice discount.
 */
function allocatePurchaseDiscount(items, discount) {
    if (!Array.isArray(items) || items.length === 0)
        fail('Purchase items are required for discount allocation.');
    const normalizedDiscount = roundMoney(finiteNumber(discount, 'Purchase discount'));
    const lineCents = items.map((item) => Math.round(roundMoney(finiteNumber(item.total, 'Purchase line total')) * 100));
    const subtotalCents = lineCents.reduce((sum, value) => sum + value, 0);
    const discountCents = Math.round(normalizedDiscount * 100);
    if (discountCents > subtotalCents)
        fail('Purchase discount cannot exceed the subtotal.');
    const allocations = lineCents.map((cents, index) => {
        const exact = subtotalCents > 0 ? discountCents * cents / subtotalCents : 0;
        const floor = Math.min(cents, Math.floor(exact));
        return { index, cents, allocated: floor, remainder: exact - floor };
    });
    let remaining = discountCents - allocations.reduce((sum, line) => sum + line.allocated, 0);
    const ranked = [...allocations].sort((a, b) => b.remainder - a.remainder || a.index - b.index);
    for (const line of ranked) {
        if (remaining <= 0)
            break;
        if (line.allocated < line.cents) {
            line.allocated += 1;
            remaining -= 1;
        }
    }
    if (remaining !== 0)
        fail('Purchase discount could not be allocated safely.');
    const allocatedByIndex = new Map(allocations.map((line) => [line.index, line.allocated]));
    return items.map((item, index) => {
        const quantity = finiteNumber(item.quantity, 'Purchase quantity', Number.MIN_VALUE, MAX_QUANTITY);
        const discountAllocated = (allocatedByIndex.get(index) ?? 0) / 100;
        const netLineTotal = (lineCents[index] - (allocatedByIndex.get(index) ?? 0)) / 100;
        return {
            ...item,
            discountAllocated,
            effectiveUnitCost: roundUnitCost(netLineTotal / quantity),
        };
    });
}
function calculateWeightedAverageCost({ currentQuantity, currentUnitCost, receivedQuantity, receivedUnitCost }) {
    const currentQty = finiteNumber(currentQuantity, 'Current stock quantity', 0, MAX_QUANTITY);
    const currentCost = roundUnitCost(finiteNumber(currentUnitCost, 'Current average cost'));
    const receivedQty = finiteNumber(receivedQuantity, 'Received quantity', 0, MAX_QUANTITY);
    const receivedCost = roundUnitCost(finiteNumber(receivedUnitCost, 'Received unit cost'));
    const totalQty = roundQuantity(currentQty + receivedQty);
    if (totalQty <= 0)
        return 0;
    if (currentQty <= 0)
        return receivedCost;
    if (receivedQty <= 0)
        return currentCost;
    return roundUnitCost(((currentQty * currentCost) + (receivedQty * receivedCost)) / totalQty);
}
function calculateOutstandingBalance(transactionRecords, paymentRecords, partyType) {
    if (!Array.isArray(transactionRecords) || !Array.isArray(paymentRecords))
        fail('Account history is invalid.');
    if (partyType !== 'customer' && partyType !== 'supplier')
        fail('Account party type is invalid.');
    const billed = transactionRecords.reduce((sum, record) => sum + finiteNumber(record.total, 'Existing transaction total'), 0);
    const upfront = transactionRecords.reduce((sum, record) => sum + finiteNumber(record.amountPaid ?? 0, 'Existing amount paid'), 0);
    const allocated = paymentRecords
        .filter((record) => record.partyType === partyType)
        .reduce((sum, record) => sum + finiteNumber(record.amount, 'Existing account payment'), 0);
    return roundMoney(Math.max(0, billed - upfront - allocated));
}
/**
 * Allocate a new customer/supplier payment to the oldest open invoices first.
 * Existing payments with allocations are replayed against their exact invoices;
 * legacy payments without allocations are applied FIFO for backwards compatibility.
 */
function allocatePaymentAcrossInvoices(transactionRecords, paymentRecords, partyType, partyId, amount, creditNotes = []) {
    if (!Array.isArray(transactionRecords) || !Array.isArray(paymentRecords))
        fail('Account history is invalid.');
    if (partyType !== 'customer' && partyType !== 'supplier')
        fail('Account party type is invalid.');
    assertId(partyId, 'Payment party');
    const partyField = partyType === 'customer' ? 'customerId' : 'supplierId';
    const invoices = transactionRecords
        .filter((record) => record && typeof record.id === 'string' && record[partyField] === partyId)
        .map((record) => {
        const total = roundMoney(finiteNumber(record.total, 'Existing invoice total'));
        const upfront = roundMoney(finiteNumber(record.amountPaid ?? 0, 'Existing amount paid'));
        if (upfront > total)
            fail('An existing invoice has payments greater than its total. Reconcile the account before recording another payment.');
        return {
            id: record.id,
            invoiceNumber: typeof record.invoiceNumber === 'string' ? record.invoiceNumber : record.id,
            partyId: record[partyField],
            createdAt: typeof record.createdAt === 'string' ? record.createdAt : '',
            balanceCents: Math.round((total - upfront) * 100),
        };
    })
        .sort((a, b) => {
        const dateDifference = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
        return (Number.isFinite(dateDifference) ? dateDifference : 0) || a.id.localeCompare(b.id);
    });
    const byId = new Map(invoices.map((invoice) => [invoice.id, invoice]));
    const orderedPayments = paymentRecords
        .filter((payment) => payment?.partyType === partyType && payment?.partyId === partyId)
        .slice()
        .sort((a, b) => {
        const dateDifference = new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime();
        return (Number.isFinite(dateDifference) ? dateDifference : 0) || String(a.id ?? '').localeCompare(String(b.id ?? ''));
    });
    const applyFifo = (cents, partyId, paymentDate) => {
        let remaining = cents;
        for (const invoice of invoices) {
            if (remaining <= 0)
                break;
            if (invoice.partyId !== partyId)
                continue;
            const invoiceDate = new Date(invoice.createdAt || 0).getTime();
            if (Number.isFinite(paymentDate) && Number.isFinite(invoiceDate) && invoiceDate > paymentDate)
                continue;
            const applied = Math.min(invoice.balanceCents, remaining);
            invoice.balanceCents -= applied;
            remaining -= applied;
        }
        return remaining;
    };
    const orderedCredits = creditNotes
        .filter((note) => note?.partyType === partyType && note?.partyId === partyId)
        .slice()
        .sort((a, b) => {
        const dateDifference = new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime();
        return (Number.isFinite(dateDifference) ? dateDifference : 0) || String(a.id ?? '').localeCompare(String(b.id ?? ''));
    });
    const events = [
        ...orderedPayments.map((record) => ({ ...record, __eventType: 'payment' })),
        ...orderedCredits.map((record) => ({ ...record, __eventType: 'credit-note' })),
    ].sort((a, b) => {
        const dateDifference = new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime();
        return (Number.isFinite(dateDifference) ? dateDifference : 0) || String(a.id ?? '').localeCompare(String(b.id ?? ''));
    });
    for (const payment of events) {
        const paymentDate = new Date(payment.createdAt || 0).getTime();
        if (payment.__eventType === 'credit-note') {
            const invoice = byId.get(payment.invoiceId);
            if (invoice && invoice.partyId === payment.partyId) {
                const creditCents = Math.round(roundMoney(finiteNumber(payment.amount, 'Existing credit note')) * 100);
                invoice.balanceCents -= Math.min(invoice.balanceCents, creditCents);
            }
            continue;
        }
        let remaining = Math.round(roundMoney(finiteNumber(payment.amount, 'Existing account payment')) * 100);
        if (Array.isArray(payment.allocations) && payment.allocations.length) {
            for (const allocation of payment.allocations) {
                if (remaining <= 0)
                    break;
                const invoice = byId.get(allocation?.invoiceId);
                const invoiceDate = invoice ? new Date(invoice.createdAt || 0).getTime() : Number.NaN;
                if (!invoice || invoice.partyId !== payment.partyId
                    || (Number.isFinite(paymentDate) && Number.isFinite(invoiceDate) && invoiceDate > paymentDate))
                    continue;
                const requested = Math.round(roundMoney(finiteNumber(allocation.amount, 'Existing invoice allocation')) * 100);
                const applied = Math.min(invoice.balanceCents, requested, remaining);
                invoice.balanceCents -= applied;
                remaining -= applied;
            }
        }
        if (remaining > 0)
            applyFifo(remaining, payment.partyId, paymentDate);
    }
    const requestedAmount = validatePaymentAmount(amount);
    const requestedCents = Math.round(requestedAmount * 100);
    const outstandingCents = invoices.reduce((sum, invoice) => sum + invoice.balanceCents, 0);
    if (requestedCents > outstandingCents) {
        fail(`Payment exceeds the outstanding ${partyType} balance of ${(outstandingCents / 100).toFixed(2)}.`);
    }
    let remaining = requestedCents;
    const allocations = [];
    for (const invoice of invoices) {
        if (remaining <= 0)
            break;
        const applied = Math.min(invoice.balanceCents, remaining);
        if (applied <= 0)
            continue;
        allocations.push({
            invoiceId: invoice.id,
            invoiceNumber: invoice.invoiceNumber,
            amount: roundMoney(applied / 100),
        });
        invoice.balanceCents -= applied;
        remaining -= applied;
    }
    if (remaining !== 0)
        fail('The payment could not be allocated exactly. Refresh the account and try again.');
    return allocations;
}
function validatePaymentAmount(amount) {
    const rounded = roundMoney(finiteNumber(amount, 'Payment amount', Number.EPSILON));
    if (rounded <= 0)
        fail('Payment amount must be at least one cent.');
    return rounded;
}
function calculateStockDelta(type, quantity, adjustmentDirection = 'decrease') {
    const amount = finiteNumber(quantity, 'Stock movement quantity', Number.MIN_VALUE, MAX_QUANTITY);
    const positiveTypes = new Set(['stock-in', 'purchase', 'return', 'opening']);
    const negativeTypes = new Set(['stock-out', 'damage']);
    if (positiveTypes.has(type))
        return amount;
    if (negativeTypes.has(type))
        return -amount;
    if (type === 'adjustment' && ['increase', 'decrease'].includes(adjustmentDirection)) {
        return adjustmentDirection === 'increase' ? amount : -amount;
    }
    fail('Stock movement type or adjustment direction is invalid.');
}
module.exports = {
    MAX_LINE_ITEMS,
    IntegrityError,
    calculateTotals,
    allocatePurchaseDiscount,
    calculateWeightedAverageCost,
    assertId,
    assertText,
    finiteNumber,
    roundMoney,
    roundUnitPrice,
    roundUnitCost,
    roundQuantity,
    validateUnitQuantity,
    validatePaymentAmount,
    validatePaymentMethod,
    calculateOutstandingBalance,
    allocatePaymentAcrossInvoices,
    calculateStockDelta,
};
