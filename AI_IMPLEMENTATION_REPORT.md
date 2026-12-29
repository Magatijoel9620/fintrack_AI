# FinAI AI reliability audit and implementation report

## Architecture found

```text
Inventory AI Assistant (AIView)
  -> Firebase client ID token
  -> Next.js Server Action: inventoryAssistant
  -> Firebase Admin ID-token verification and UID/business equality
  -> Firestore-backed per-user rate limit
  -> owner-verified business doc + products/sales/purchases (parallel, bounded)
  -> capped summaries and question
  -> Genkit getAI() + @genkit-ai/googleai + googleai/gemini-3.8-flash
  -> validated answer -> UI

Test Gemini
  -> authenticated POST /api/diagnostics/ai (maxDuration 25s)
  -> Firebase Admin verification + per-user diagnostic rate limit
  -> fixed tiny Genkit generation (no Firestore business context)
```

`AIView` is the mounted Inventory assistant. `advisor-view.tsx`, spending analysis, and invoice scanning are separate paths; receipt scanning is mounted through `ScanReceiptModal`. The active Inventory assistant had no Firebase callable dependency. Diagnostics and assistant both use the same lazy `getAI()` plugin/model configuration.

## Root-cause findings

- The environment file available to this local audit has a non-empty `GOOGLE_GENAI_API_KEY`; it takes precedence over `GEMINI_API_KEY`, then `GOOGLE_API_KEY`. The secret value was not printed. This says nothing about Vercel Production’s environment.
- A minimal direct Generative Language API call using that configured key and current source model received HTTP 503 `UNAVAILABLE`. A minimal Genkit invocation also failed and is now classified as `ai_provider_unreachable` / 503. Therefore the key, API access, and successful model generation are **not verified**; the observed response indicates transient provider unavailability, not proof of invalid credentials.
- The configured identifier remains `googleai/gemini-3.8-flash`. No source evidence justified changing it. Google’s current model references indicate this ID exists, but access for the production project remains unverified. See [Google Gemini API model documentation](https://ai.google.dev/gemini-api/docs/models).
- The diagnostic’s 502 was application-generated: unknown provider failures fell through `classifyAIProviderError` to `ai_provider_error` / 502. The classifier now recognizes unavailable and timeout categories separately and returns 503/504.
- The assistant’s observed production 504 cannot be attributed conclusively without Vercel runtime logs/config and production telemetry. The action used bounded parallel Firestore reads, but it allowed 250 products and 100 sales plus 100 purchases and up to 90,000 JSON characters, and had no explicit generation deadline. Those can increase latency. It now uses smaller bounds and an 18-second abort deadline. Vercel’s deployed plan/runtime settings and logs are still required to determine whether the reported 504 came from the provider, platform timeout, or another deployment-specific condition.

## Changes

- `src/ai/genkit.ts`: consistent whitespace-aware configuration detection and safe selected-variable accessor.
- `src/ai/flows/inventory-assistant.ts`: smaller bounded Firestore pages, reduced serialized prompt caps, per-stage timing with correlation IDs, cancellable 18-second model deadline, safe categorized errors.
- `src/app/api/diagnostics/ai/route.ts`: tiny bounded live generation, timeout, stage/category/correlation output and safe logs. No business data reads.
- `src/lib/app-errors.mjs`: AI-specific provider-unavailable, timeout, quota, model, credential, context and Genkit categories.
- `src/components/inventory/ai-view.tsx`: synchronous duplicate-submit guard.
- `tests/app-errors.test.mjs`: regression coverage for provider unavailable, request deadline, and quota classifications.

## Verification

- `npm test`: passed, 151 tests.
- `npm run typecheck`: passed after the source changes.
- `npm run build`: passed. Next completed static generation and build tracing; it emitted an existing OpenTelemetry dependency warning and a stale Browserslist data notice.
- `npm --prefix functions run build`: passed as the final command in the combined build run.
- Provider smoke checks were performed against the local environment without printing the key. Direct API returned 503 `UNAVAILABLE`; Genkit returned a provider-unreachable classification. No successful generation occurred.

## Security and limitations

No credentials, prompts, business records, or model response text are logged. Firestore ownership checks and AI rate limits remain. No Firestore rules, financial calculations, cloud functions, or environment variables were changed. This local audit cannot inspect Vercel Production environment values, deployed source revision, function plan/configuration, or production runtime logs.
