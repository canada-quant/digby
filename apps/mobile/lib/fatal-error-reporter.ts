/**
 * Device→server JS fatal-error reporting (install + flush), 2026-12-25.
 *
 * Installed from lib/fatal-error-bootstrap.ts — imported FIRST by index.ts,
 * before lib/background and expo-router/entry — so the global ErrorUtils
 * handler is in place before any app module evaluates.
 *
 * On a fatal JS exception (the `isFatal === true` branch RN passes to the
 * global handler — the one that ends at RCTFatal → expo-updates' ErrorRecovery
 * → abort) the handler:
 *   1. persists the record SYNCHRONOUSLY through lib/widget-storage.ts (App
 *      Group UserDefaults on iOS / SharedPreferences on Android — a native
 *      sync call, so the write lands before expo-updates aborts the process
 *      ~1–2 s later);
 *   2. fires a best-effort POST to the existing client-error ingest
 *      (POST /api/digby/client-error);
 *   3. calls the PREVIOUS handler so React Native and expo-updates behave
 *      exactly as before — the crash is never swallowed.
 *
 * On the next launch flushPendingFatalReports() POSTs whatever is still
 * pending and removes only the records the server ACCEPTED (2xx). A transport
 * failure keeps the record for the next launch; the server dedupes by
 * signature anyway (client-error-throttle), so a double send is one row.
 *
 * Everything here is total: a crash reporter must never become a second crash.
 */
import Constants from 'expo-constants';
import * as Application from 'expo-application';
import * as Updates from 'expo-updates';
import { Platform } from 'react-native';
import { API_BASE_URL } from './config';
import { readSharedString, writeSharedString } from './widget-storage';
import {
  BOUNDARY_ERROR_SOURCE,
  FATAL_ERROR_STORAGE_KEY,
  appendPendingRecord,
  clientErrorPayload,
  createFatalErrorRecord,
  pendingFromStorage,
  removePendingRecord,
  type FatalErrorContext,
  type FatalErrorRecord,
} from './fatal-error-report';

type GlobalErrorHandler = (error: unknown, isFatal?: boolean) => void;
interface ErrorUtilsLike {
  getGlobalHandler?: () => GlobalErrorHandler;
  setGlobalHandler?: (handler: GlobalErrorHandler) => void;
}

let installed = false;

/** The build identity the report carries — every read is best-effort. */
function readContext(): FatalErrorContext {
  let appVersion: string | undefined;
  let buildNumber: string | undefined;
  try {
    appVersion =
      Application.nativeApplicationVersion ??
      ((Constants.expoConfig?.version as string | undefined) || undefined);
    buildNumber = Application.nativeBuildVersion ?? undefined;
  } catch {
    /* native module unavailable (Expo Go / tests) */
  }
  let runtimeVersion: string | undefined;
  let updateId: string | null = null;
  let embedded: boolean | undefined;
  try {
    if (Updates.isEnabled) {
      runtimeVersion = Updates.runtimeVersion ?? undefined;
      updateId = Updates.updateId ?? null;
      embedded = Updates.isEmbeddedLaunch;
    }
  } catch {
    /* expo-updates unavailable */
  }
  let platform: string | undefined;
  try {
    platform = `${Platform.OS} ${String(Platform.Version)}`;
  } catch {
    /* Platform unavailable */
  }
  return { appVersion, buildNumber, runtimeVersion, updateId, embedded, platform };
}

/** The server the app is pointed at right now (self-host override honoured). */
async function resolveBaseUrl(): Promise<string> {
  try {
    const session = await import('./session');
    const url = await session.loadServerUrl();
    if (url) return url.replace(/\/+$/, '');
  } catch {
    /* fall back to the build default */
  }
  return API_BASE_URL.replace(/\/+$/, '');
}

async function postRecord(record: FatalErrorRecord, baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/api/digby/client-error`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(clientErrorPayload(record)),
    });
    return res.status >= 200 && res.status < 300;
  } catch {
    return false;
  }
}

function persistPending(record: FatalErrorRecord): void {
  try {
    const raw = readSharedString(FATAL_ERROR_STORAGE_KEY);
    writeSharedString(FATAL_ERROR_STORAGE_KEY, appendPendingRecord(raw, record));
  } catch {
    /* storage unavailable — the immediate POST below is the fallback */
  }
}

function clearDelivered(record: FatalErrorRecord): void {
  try {
    const raw = readSharedString(FATAL_ERROR_STORAGE_KEY);
    writeSharedString(FATAL_ERROR_STORAGE_KEY, removePendingRecord(raw, record));
  } catch {
    /* stays pending; the next launch retries and the server dedupes */
  }
}

/** Capture one thrown JS error: persist synchronously, then best-effort POST. */
function captureError(error: unknown, source?: string): FatalErrorRecord | null {
  try {
    const record = createFatalErrorRecord(error, readContext(), source ? { source } : {});
    persistPending(record);
    void resolveBaseUrl()
      .then((baseUrl) => (baseUrl ? postRecord(record, baseUrl) : false))
      .then((ok) => {
        if (ok) clearDelivered(record);
      })
      .catch(() => {});
    return record;
  } catch {
    return null;
  }
}

/**
 * Wrap React Native's global JS error handler. Idempotent; returns false when
 * the runtime has no ErrorUtils global. The previous handler still runs, so
 * the fatal flow (RCTFatal → expo-updates ErrorRecovery) is unchanged.
 */
export function installFatalErrorHandler(): boolean {
  try {
    if (installed) return true;
    const eu = (globalThis as { ErrorUtils?: ErrorUtilsLike }).ErrorUtils;
    if (!eu || typeof eu.setGlobalHandler !== 'function' || typeof eu.getGlobalHandler !== 'function') {
      return false;
    }
    const previous = eu.getGlobalHandler();
    eu.setGlobalHandler((error: unknown, isFatal?: boolean) => {
      if (isFatal) captureError(error);
      if (typeof previous === 'function') previous(error, isFatal);
    });
    installed = true;
    return true;
  } catch {
    return false;
  }
}

/**
 * Report a render error caught by expo-router's ErrorBoundary (source
 * 'error-boundary', the source the web reporter already uses). Non-fatal, so
 * an immediate POST normally lands — the sync persist is the belt-and-braces.
 */
export function reportCaughtJsError(error: unknown): void {
  captureError(error, BOUNDARY_ERROR_SOURCE);
}

/**
 * POST every record a previous launch left pending; remove each one only
 * after the server accepted it (2xx). Returns the number delivered.
 */
export async function flushPendingFatalReports(): Promise<number> {
  let records: FatalErrorRecord[];
  try {
    records = pendingFromStorage(readSharedString(FATAL_ERROR_STORAGE_KEY));
  } catch {
    return 0;
  }
  if (records.length === 0) return 0;
  const baseUrl = await resolveBaseUrl();
  if (!baseUrl) return 0;
  let sent = 0;
  for (const record of records) {
    if (!(await postRecord(record, baseUrl))) continue;
    sent += 1;
    clearDelivered(record);
  }
  return sent;
}
