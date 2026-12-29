import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import { firebaseApp, firebaseEmulatorHost, useFirebaseEmulators } from "@/lib/firebase";
import { friendlyAppError } from "@/lib/app-errors.mjs";

const FUNCTIONS_REGION = "europe-west1";

/**
 * Invoke a server-authoritative financial or inventory operation.
 * There is deliberately no Firestore-client fallback: once a cloud workflow
 * is migrated, an unavailable callable must fail closed rather than silently
 * return to client-trusted writes.
 */
export async function callTrustedTransaction<TResponse>(
  functionName: string,
  payload: Record<string, unknown>,
): Promise<TResponse> {
  if (!firebaseApp) {
    throw new Error("Cloud transaction services are not configured for this application.");
  }

  try {
    const functions = getFunctions(firebaseApp, FUNCTIONS_REGION);
    if (typeof window !== "undefined" && useFirebaseEmulators) {
      const emulatorWindow = window as Window & { __finaiEmulatorConnections?: Set<string> };
      const connections = emulatorWindow.__finaiEmulatorConnections ??= new Set<string>();
      if (!connections.has("functions")) {
        connectFunctionsEmulator(functions, firebaseEmulatorHost, 5001);
        connections.add("functions");
      }
    }
    const callable = httpsCallable<Record<string, unknown>, TResponse>(
      functions,
      functionName,
      { timeout: 60_000 },
    );
    const result = await callable(payload);
    return result.data;
  } catch (error) {
    const details = error as { code?: unknown; message?: unknown };
    const code = typeof details?.code === "string" ? details.code : "";
    const message = typeof details?.message === "string" ? details.message : "";

    if (code === "functions/unauthenticated") {
      throw new Error("Your sign-in session has expired. Sign in again and retry.");
    }
    if (code === "functions/permission-denied") {
      throw new Error("The server could not verify ownership of this business workspace.");
    }
    if (code === "functions/failed-precondition") {
      throw new Error(message || "This transaction is no longer valid. Refresh the workspace and try again.");
    }
    if (code === "functions/already-exists") {
      throw new Error(message || "This reference has already been used.");
    }
    if (code === "functions/unavailable" || code === "functions/deadline-exceeded") {
      throw new Error("The secure transaction service is temporarily unavailable. No client-side transaction was attempted; please retry.");
    }
    throw new Error(friendlyAppError({ code, message }, "The secure transaction could not be completed."));
  }
}
