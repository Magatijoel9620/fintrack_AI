import { getApps, initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, getAuth, GoogleAuthProvider, type Auth } from "firebase/auth";
import { connectFirestoreEmulator, getFirestore, type Firestore } from "firebase/firestore";

/**
 * Emulator mode is deliberately opt-in. When enabled, use a demo project ID
 * so local browser traffic cannot accidentally target the production project.
 */
export const useFirebaseEmulators = process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS === "true";
export const firebaseEmulatorHost = process.env.NEXT_PUBLIC_FIREBASE_EMULATOR_HOST || "127.0.0.1";

export const firebasePublicConfig = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY ?? "",
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN ?? "",
  projectId: useFirebaseEmulators
    ? (process.env.NEXT_PUBLIC_FIREBASE_EMULATOR_PROJECT_ID || "demo-finai")
    : (process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? ""),
  storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ?? "",
  messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID ?? "",
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID ?? "",
};

export const isFirebaseConfigured = Boolean(
  firebasePublicConfig.apiKey && firebasePublicConfig.authDomain && firebasePublicConfig.projectId &&
  firebasePublicConfig.storageBucket && firebasePublicConfig.messagingSenderId && firebasePublicConfig.appId
);
export const firebaseApp: FirebaseApp | undefined = isFirebaseConfigured
  ? (getApps()[0] ?? initializeApp(firebasePublicConfig))
  : undefined;
export const auth: Auth | null = firebaseApp ? getAuth(firebaseApp) : null;
export const db: Firestore | null = firebaseApp ? getFirestore(firebaseApp) : null;
export const googleProvider = new GoogleAuthProvider();

// Connect immediately after SDK initialization, before application modules can
// issue their first Auth or Firestore request. Never enable this in production.
if (typeof window !== "undefined" && useFirebaseEmulators && auth && db) {
  const emulatorWindow = window as Window & { __finaiEmulatorConnections?: Set<string> };
  const connections = emulatorWindow.__finaiEmulatorConnections ??= new Set<string>();
  if (!connections.has("auth")) {
    connectAuthEmulator(auth, `http://${firebaseEmulatorHost}:9099`, { disableWarnings: true });
    connections.add("auth");
  }
  if (!connections.has("firestore")) {
    connectFirestoreEmulator(db, firebaseEmulatorHost, 8080);
    connections.add("firestore");
  }
}
