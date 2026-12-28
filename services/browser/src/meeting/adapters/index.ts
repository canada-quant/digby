/** SUP-4 — the per-platform adapters, by platform. */

import type { RemoteMeetingPlatform } from '../shared';
import { meetAdapter } from './meet';
import { teamsAdapter } from './teams';
import type { MeetingAdapter } from './types';
import { zoomAdapter } from './zoom';

export const MEETING_ADAPTERS: Readonly<Record<RemoteMeetingPlatform, MeetingAdapter>> = {
  meet: meetAdapter,
  zoom: zoomAdapter,
  teams: teamsAdapter,
};

export type { MeetingAdapter, SelectorSet, Marker } from './types';
