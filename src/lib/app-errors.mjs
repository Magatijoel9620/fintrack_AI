function readCode(error) {
  if (!error || typeof error !== 'object') return '';
  const code = error.code ?? error.errorCode ?? error.statusCode;
  return typeof code === 'string' || typeof code === 'number' ? String(code).toLowerCase() : '';
}

function readMessage(error) {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error) return String(error.message ?? '');
  return typeof error === 'string' ? error : '';
}

function hasSensitiveValue(message) {
  return /AIza[0-9A-Za-z_-]{20,}|\bwhsec_[A-Za-z0-9_-]+|\bre_[A-Za-z0-9_-]+|BEGIN (?:RSA )?PRIVATE KEY|Bearer\s+[A-Za-z0-9._-]+/i.test(message);
}

/** Convert low-level Firebase, browser, API and AI failures into safe user-facing guidance. */
export function friendlyAppError(error, fallback = 'FinAI could not complete that action. Check your connection and try again.') {
  const code = readCode(error);
  const message = readMessage(error);
  const normalized = message.toLowerCase();

  if (code === 'messaging/token-subscribe-failed' || normalized.includes('token-subscribe-failed')) {
    return 'Firebase could not register this browser for push notifications. In Google Cloud Console, enable the FCM Registration API for fintrack-ai-d0120 and ensure the Firebase web API key allows that API (and Firebase Installations API if the key is API-restricted). Confirm the web-app configuration and Web Push VAPID key belong to the same project, then retry.';
  }
  if (code === 'messaging/unsupported-browser' || code === 'messaging/unsupported-environment') {
    return 'This browser or browsing mode does not support Firebase web push notifications. Try a supported browser in a secure HTTPS tab.';
  }
  if (code === 'messaging/permission-blocked' || code === 'messaging/permission-default') {
    return 'Browser notification permission is not granted. Allow notifications for FinAI in your browser site settings, then retry.';
  }
  if (code === 'functions/unauthenticated' || code === 'unauthenticated' || code === 'auth/id-token-expired' || code === 'auth/user-token-expired') {
    return 'Your sign-in session has expired. Sign in again and retry.';
  }
  if (code === 'functions/permission-denied' || code === 'permission-denied' || code === 'firestore/permission-denied') {
    return 'FinAI could not verify permission to access this workspace. Refresh your session and check that you are signed in to the correct business account.';
  }
  if (code === 'functions/not-found' || code === 'functions/internal' && normalized.includes('internal[0]')) {
    return 'This secure backend operation is not deployed in the configured Firebase region. It needs a deployed backend endpoint before it can be used.';
  }
  if (code === 'functions/internal' || code === 'functions/unavailable' || code === 'functions/deadline-exceeded' || normalized.includes('internal[0]')) {
    return 'The secure backend could not complete this operation. No client-side write fallback was attempted. Check the backend deployment and server logs, then retry.';
  }
  if (code === 'ai_context_error') return 'FinAI could not load the business information for this request. Check workspace access and try again.';
  if (code === 'ai_provider_timeout') return 'The AI request took too long. Please shorten the question and try again.';
  if (code === 'ai_provider_unreachable') return 'Gemini is temporarily unavailable. Please try again shortly.';
  if (code === 'ai_model_unavailable') return 'The configured Gemini model is unavailable to this project. Check model access in Google AI Studio.';
  if (code === 'ai_invalid_credentials') return 'Gemini rejected the configured server credentials. Check the GOOGLE_GENAI_API_KEY value and Google API restrictions in Vercel.';
  if (code === 'ai_quota_exceeded') return 'Gemini is rate-limiting requests or the project quota is exhausted. Please try again later.';
  if (code === 'ai_genkit_error') return 'FinAI could not initialize its Gemini integration. Check the server runtime logs and redeploy.';
  if (code === 'resource-exhausted' || code === 'functions/resource-exhausted' || code === '429') {
    return message && !hasSensitiveValue(message) ? message : 'This action has reached its request limit. Wait briefly and try again.';
  }
  if (code === 'unavailable' || code === 'network-request-failed' || code === 'failed-precondition') {
    return message && !hasSensitiveValue(message) ? message : 'The service is temporarily unavailable. Check your connection and retry.';
  }
  if (normalized.includes('firebase_admin_service_account_json') || normalized.includes('default credentials') || normalized.includes('could not load the default credentials')) {
    return 'FinAI could not authenticate its secure server connection to Firebase. Check the server-side Firebase Admin credentials and project ID in Vercel.';
  }
  if (normalized.includes('gemini api key is not configured') || normalized.includes('api key is not configured') || normalized.includes('ai service is not configured') || normalized.includes('intelligence is not configured')) {
    return 'FinAI AI is not configured on the server. Add a valid GOOGLE_GENAI_API_KEY to the Vercel Production environment and redeploy.';
  }
  if (['401', '403', 'unauthenticated', 'permission_denied', 'forbidden'].includes(code)
    || normalized.includes('api_key_invalid') || normalized.includes('api key not valid')
    || normalized.includes('invalid api key') || normalized.includes('unauthenticated') && normalized.includes('google')) {
    return 'Google Gemini rejected the configured credentials or project access. Check that GOOGLE_GENAI_API_KEY is an active Google AI Studio key, the Generative Language API is enabled, and any API-key restrictions allow this API.';
  }
  if (normalized.includes('resource_exhausted') || normalized.includes('quota') || normalized.includes('rate limit') || normalized.includes('429')) {
    return 'Google Gemini is temporarily limiting requests or the project quota has been reached. Check the API project quota and retry later.';
  }
  if (normalized.includes('model not found') || normalized.includes('not_found') || normalized.includes('404')) {
    return 'The configured Gemini model is not available to this API project. Check the model ID and API access, then retry.';
  }
  if (normalized.includes('fetch failed') || normalized.includes('enotfound') || normalized.includes('timed out') || normalized.includes('timeout')) {
    return 'FinAI could not reach the service. Check the network connection and try again.';
  }

  if (message && message.length <= 240 && !hasSensitiveValue(message)) return message;
  return fallback;
}

/** Stable category/status for the authenticated Gemini connectivity probe. */
export function classifyAIProviderError(error) {
  const code = readCode(error);
  const message = readMessage(error).toLowerCase();
  if (message.includes('api key is not configured')) return { code: 'ai_not_configured', status: 503 };
  if (['401', '403', 'unauthenticated', 'unauthorized', 'permission_denied', 'forbidden'].includes(code)
    || message.includes('api_key_invalid') || message.includes('api key not valid') || message.includes('invalid api key')) {
    return { code: 'ai_invalid_credentials', status: 503 };
  }
  if (code === '429' || code.includes('resource_exhausted') || message.includes('resource_exhausted') || message.includes('quota') || message.includes('rate limit') || message.includes('429')) {
    return { code: 'ai_quota_exceeded', status: 429 };
  }
  if (code === '404' || code.includes('not_found') || message.includes('model not found') || message.includes('not_found') || message.includes('404')) {
    return { code: 'ai_model_unavailable', status: 503 };
  }
  if (code === 'deadline_exceeded' || code === 'deadline-exceeded' || message.includes('deadline exceeded') || message.includes('timed out') || message.includes('timeout') || error?.name === 'AbortError') {
    return { code: 'ai_provider_timeout', status: 504 };
  }
  if (code === '503' || code === 'unavailable' || code === 'service_unavailable' || message.includes('service unavailable') || message.includes('unavailable') || message.includes('fetch failed') || message.includes('enotfound')) {
    return { code: 'ai_provider_unreachable', status: 503 };
  }
  return { code: 'ai_genkit_error', status: 502 };
}
