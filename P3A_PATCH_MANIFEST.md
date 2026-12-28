# P3A patch manifest

Incremental changes for invoice-level payment allocations and ageing:

- `functions/src/index.ts`
- `functions/src/financial-integrity.js`
- `functions/src/financial-integrity.d.ts`
- `functions/README.md`
- `src/lib/accounting-core.mjs`
- `src/lib/accounting-core.d.mts`
- `src/lib/accounting.ts`
- `src/context/inventory-context.tsx`
- `src/components/inventory/accounting-view.tsx`
- `src/types/index.ts`
- `tests/accounting.test.mjs`
- `tests/trusted-transaction-core.test.mjs`
- `tests/functions-emulator.test.mjs`
- `docs/P3A_INVOICE_ALLOCATIONS_AND_AGEING_2026-12-27.md`

Apply over the already-updated P0 + P1 + P2 project. No Firestore rules or data migration are included.
