# Deployment

This patch changes the Next.js client and authenticated API. Commit and push the files listed in the implementation report, then allow Vercel to deploy the target branch (or deploy that commit using your normal Vercel workflow). A Vercel redeployment is required. No environment variables, Firebase Functions deployment, Firestore rules, database changes, or cron-job.org changes are required.

The API continues to verify Firebase ID tokens with Firebase Admin and derives the workspace UID from the verified token. The 30-second successful manual-refresh cooldown remains per business. Scheduled business-alert processing continues using its independent cursor.

See `IMPLEMENTATION_REPORT.md` for root cause and verification results.
