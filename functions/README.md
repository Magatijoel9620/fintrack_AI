# FinAI trusted Cloud Functions

The application uses authenticated callable functions for inventory and accounting mutations. Firestore client rules intentionally make these collections read-only; the Admin SDK writes them only after checking owner identity, subscription status, workspace currency, current stock or account balance, and all derived totals inside Firestore transactions.

## Runtime and region

- Node.js runtime: 20
- Callable region: `europe-west1`
- Firestore: the default database
- Required functions package: `firebase-admin` and `firebase-functions`

## Build and deploy

```bash
cd functions
npm install
npm run build
cd ..
firebase deploy --only functions
```

`firebase.json` also runs the Functions TypeScript build as a predeploy step. The scheduled `refreshPlatformMetrics` function is included in the same deployment.

## Trusted operations

- `createProduct`: creates a product, unique SKU/barcode index locks and, when needed, its opening stock movement atomically.
- `updateProduct`: updates master data without allowing stock quantity or historical average cost edits.
- `adjustStock`: appends a reasoned stock movement and changes the product balance atomically.
- `recordSale`: reads authoritative product prices and stock, recalculates totals, checks invoice uniqueness and writes the sale plus stock movements atomically.
- `recordPurchase`: recalculates totals, allocates invoice discounts in cents, updates weighted-average cost and writes movements atomically.
- `recordAccountPayment`: rechecks invoice-level balances in the same transaction, allocates the payment to the oldest open invoices first, and stores the invoice allocation breakdown with the payment.

Callable requests include the expected workspace currency to detect stale forms. Sale, purchase, payment and stock-movement requests also use request hashes to make retries idempotent and reject reuse of an ID for a different payload. The POS and payment forms retain a stable request ID while the same submission is retried. SKU, barcode and invoice reference uniqueness is protected by deterministic index documents in the same transaction as the relevant record creation/update.

## Emulator verification

Run from the project root after dependencies and Firebase CLI are available:

```bash
npm run test:emulator
```

This builds the Functions package, starts Auth, Firestore and Functions emulators, then runs both security-rules and callable integration tests. The integration tests create disposable emulator users and businesses; they do not access production data.

## Deployment order

Deploy during a short release window in this order:

1. Build and deploy the callable Functions: `firebase deploy --only functions`.
2. Deploy the updated web application so it calls the trusted Functions.
3. Deploy Firestore rules last: `firebase deploy --only firestore:rules`.
4. Ask users to refresh open sessions. Cached older clients that still attempt direct inventory writes will receive permission-denied after the rule cutover.

Do not deploy read-only rules before the callable Functions and updated web application are available. This patch does not deploy anything or modify live data.

Never store service-account credentials in the repository. The scheduled metrics function writes aggregate counts only and does not export customer, supplier, invoice, payment-reference or transaction-content data.
