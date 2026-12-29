export function friendlyAppError(error: unknown, fallback?: string): string;
export function classifyAIProviderError(error: unknown): { code: string; status: number };
