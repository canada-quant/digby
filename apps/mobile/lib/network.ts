/**
 * Online / offline (SUP-8). expo-network reports connectivity changes; the
 * screens show an offline banner and keep what they loaded last, and refresh
 * when the connection comes back.
 */

import { useNetworkState } from 'expo-network';

/** True unless the OS says there is no connection (unknown counts as online). */
export function useOnline(): boolean {
  const state = useNetworkState();
  if (state.isConnected === false) return false;
  if (state.isInternetReachable === false) return false;
  return true;
}
