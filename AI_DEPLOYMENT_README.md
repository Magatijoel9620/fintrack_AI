# AI reliability deployment

Deploy the changed Next.js source to Vercel. No Functions deployment or new environment variable is introduced. Keep `GOOGLE_GENAI_API_KEY` server-only; the current source selects it before `GEMINI_API_KEY`, then `GOOGLE_API_KEY`.

After deployment, sign in to FinAI and open Inventory → AI Assistant:

1. Select **Test Gemini**. The response includes a safe category, stage, correlation ID, model name and elapsed time. It sends only a tiny fixed prompt and does not read business Firestore records.
2. Ask a short question such as “Which products should I reorder first?” The server verifies the Firebase ID token, checks ownership and rate limit, loads bounded product/sales/purchase pages in parallel, then sends capped summaries to Genkit/Gemini.
3. Open Vercel → Project → Logs, filter for `FINAI_AI_DIAGNOSTIC`, `FINAI_AI_REQUEST_STARTED`, `FINAI_AI_STAGE`, `FINAI_AI_RESPONSE_RETURNED`, or `FINAI_AI_REQUEST_FAILED`. Correlate entries by the ID. Logs omit prompts, records, credentials and model response text.
4. A `provider_generation` failure with `ai_provider_unreachable` points to Google API availability/network. `ai_invalid_credentials`, `ai_model_unavailable`, `ai_quota_exceeded` and `ai_provider_timeout` identify their own categories. A failed `business_context` stage points to authenticated Firestore access or reads.

The local configured-key smoke check performed during this audit returned HTTP 503 `UNAVAILABLE` from Google’s Generative Language API. Retest after deploy; an unavailable response cannot prove key validity or model authorization. The Vercel project plan, deployed function settings and production runtime logs must be checked in that project to determine the observed 504’s exact platform cause.
