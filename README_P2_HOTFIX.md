# finAI P2 purchase allocation hotfix

Apply this incremental patch over the existing P0 + P1 + P2 project from the repository root:

```bash
unzip -o finAI_P2_purchase_allocation_hotfix_2026-12-27.zip -d .
npm test
npm run typecheck
npm run build
```

The hotfix corrects both the declaration and runtime behavior of `allocatePurchaseDiscount()`: purchase line identity and pricing properties are preserved, with discount and effective unit cost appended. It adds a regression test for those preserved fields. No Firestore rules, environment variables, or migrations are changed.
