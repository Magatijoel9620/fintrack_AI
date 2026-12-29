import { genkit } from 'genkit';
import { googleAI } from '@genkit-ai/googleai';

type GenkitInstance = ReturnType<typeof genkit>;
let instance: GenkitInstance | undefined;

export const FINAI_GEMINI_MODEL = 'googleai/gemini-3.8-flash';

function configuredGeminiApiKey(): string {
  return [process.env.GOOGLE_GENAI_API_KEY, process.env.GEMINI_API_KEY, process.env.GOOGLE_API_KEY]
    .map((value) => String(value ?? '').trim())
    .find(Boolean) ?? '';
}

export function isGeminiConfigured(): boolean {
  return Boolean(configuredGeminiApiKey());
}

export function configuredGeminiVariable(): string | null {
  for (const name of ['GOOGLE_GENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'] as const) {
    if (String(process.env[name] ?? '').trim()) return name;
  }
  return null;
}

/**
 * Build Genkit lazily so a missing provider key is handled by the server
 * action's normal error response rather than crashing a Server Component
 * module while it is being loaded.
 */
export function getAI(): GenkitInstance {
  if (instance) return instance;

  const googleApiKey = configuredGeminiApiKey();

  if (!googleApiKey) {
    throw new Error('Gemini API key is not configured on the server.');
  }

  instance = genkit({
    plugins: [googleAI({ apiKey: googleApiKey })],
    model: FINAI_GEMINI_MODEL,
  });

  return instance;
}
