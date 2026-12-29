# Vercel cron troubleshooting

This guide covers the scheduled API routes:

- [`/api/cron/business-alerts`](./src/app/api/cron/business-alerts/route.ts)
- [`/api/cron/platform-metrics`](./src/app/api/cron/platform-metrics/route.ts)
- [`/api/cron/notification-delivery`](./src/app/api/cron/notification-delivery/route.ts)

## What the errors mean

- **401**: `CRON_SECRET` is missing, shorter than 32 characters, or does not match the bearer token. Local requests with an unset secret should be rejected.
- **GET 405**: Vercel Cron sends `GET`; the three routes accept authenticated `GET` and `POST` requests.
- **POST 500 with `FAILED_PRECONDITION`**: Firestore is missing a required collection-group index. Definitions are in [`firestore.indexes.json`](./firestore.indexes.json), referenced by [`firebase.json`](./firebase.json).

## Configure authentication

Set `CRON_SECRET` in the Vercel Production environment to a strong random value of at least 32 characters. Vercel Cron sends it in the `Authorization: Bearer <CRON_SECRET>` header.

If using cron-job.org instead, configure the job to use **POST** and add this request header:

```text
Authorization: Bearer <the exact CRON_SECRET value>
```

Do not put the secret in the URL or query string. Requests without a valid secret return `401`.

## Configure a schedule

The repository has no `vercel.json` schedule declaration, so deploying the routes alone does not schedule them. Configure exactly one scheduler. The existing cron-job.org setup uses POST; Vercel Cron uses GET. Suggested schedules are every minute for business alerts and hourly for platform metrics (the metrics job also throttles successful refreshes to once per 55 minutes).

## Deploy the Firestore indexes

Deploy the indexes to the Firebase project used by the application:

```bash
npx --yes firebase-tools@latest deploy --only firestore:indexes --project fintrack-ai-d0120
```

Using `npx` avoids the broken standalone `firebase` executable that may print `Pkg: Error reading from file.` Review any prompt about deleting indexes and preserve existing indexes not represented in the repository config. Firestore index creation can take time; wait until the new indexes are enabled before retrying the job.

The config includes collection-group indexes for `notifications.deliveryQueued`, `notifications.createdAt`, `notificationDeliveries.nextAttemptAt`, `notificationDeliveries.email.providerId`, and `subscriptionPaymentRequests.status`. The last field supports the platform metrics pending-payment-request count; other platform metric counts and business-alert reads use standard collection indexes.

## Verify the endpoint

An authenticated request executes the real scheduled job; it is not a health check. The business-alert job can create notifications, while notification-delivery can send email and push messages. Test only when those effects are expected, preferably in a Preview deployment with test data.

```bash
CRON_SECRET="$(python3 -c 'import getpass; print(getpass.getpass("CRON_SECRET: "))')"
printf 'header = "Authorization: Bearer %s"\n' "$CRON_SECRET" |
  curl --config - --request POST --include --silent --show-error \
    "https://finai.hempongroup.co.ke/api/cron/business-alerts"
printf 'header = "Authorization: Bearer %s"\n' "$CRON_SECRET" |
  curl --config - --request POST --include --silent --show-error \
    "https://finai.hempongroup.co.ke/api/cron/platform-metrics"
unset CRON_SECRET
```

Expected results:

- `200` with `ok: true`: the job completed or was safely skipped because it was already complete/recently refreshed or another run holds the lock.
- `401`: `CRON_SECRET` is missing, too short, or does not match the request header.
- `500`: inspect the Vercel function logs for the underlying job failure. If the message mentions a missing Firestore index, confirm the index deployment is complete.
