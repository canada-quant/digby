/**
 * Side-effect bootstrap for the JS fatal-error reporter (2026-12-25).
 *
 * Imported FIRST by index.ts — a side-effect import's place in the import
 * list IS its module-evaluation order, so this runs before lib/background and
 * expo-router/entry: the global ErrorUtils handler is installed before any app
 * module evaluates, and a report persisted by the previous launch is flushed
 * to the backend now.
 */
import { flushPendingFatalReports, installFatalErrorHandler } from './fatal-error-reporter';

installFatalErrorHandler();
void flushPendingFatalReports();
