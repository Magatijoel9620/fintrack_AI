export function isFractionalUnit(unit: string): boolean;
export function roundQuantity(value: number): number;
export function roundQuantityDelta(value: number): number;
export function validateUnitQuantity(value: number, unit: string, label?: string, allowZero?: boolean): number;
export function roundUnitPrice(value: number): number;
export function roundUnitCost(value: number): number;
export function allocatePurchaseDiscount<T extends { quantity: number; total: number }>(items: T[], discount?: number): Array<T & { discountAllocated: number; effectiveUnitCost: number }>;
export function calculateWeightedAverageCost(input: { currentQuantity: number; currentUnitCost: number; receivedQuantity: number; receivedUnitCost: number }): number;
