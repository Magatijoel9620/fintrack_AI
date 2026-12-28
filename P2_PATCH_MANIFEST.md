# P2 patch manifest

Incremental P2 trusted-transaction patch. Apply over the project with P0 and P1 already applied.

Included paths:

- `firebase.json`
- `firestore.rules`
- `package.json`
- `functions/README.md`
- `functions/src/index.ts`
- `functions/src/financial-integrity.js`
- `functions/src/financial-integrity.d.ts`
- `src/context/inventory-context.tsx`
- `src/lib/firebase.ts`
- `src/lib/trusted-transactions.ts`
- `src/components/inventory/products-view.tsx`
- `src/components/inventory/transactions-view.tsx`
- `src/components/inventory/accounting-view.tsx`
- `src/components/inventory/stock-view.tsx`
- `tests/firestore-emulator.test.mjs`
- `tests/trusted-transaction-core.test.mjs`
- `tests/functions-emulator.test.mjs`
- `docs/P2_TRUSTED_TRANSACTION_ARCHITECTURE_2026-12-27.md`

No dependency lockfiles, `node_modules`, Firebase credentials, build outputs or production data are included.
