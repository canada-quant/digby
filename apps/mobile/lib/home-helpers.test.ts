import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatWeatherMeta,
  isEventPast,
  summarizeCalendar,
  weatherIconKind,
} from './home-helpers';

test('summarizeCalendar splits past and upcoming events and positions Now divider', () => {
  const nowMs = Date.parse('2026-11-30T19:00:00Z');
  const events = [
    {
      title: 'Morning standup',
      startTime: '9:00 AM',
      endTime: '9:30 AM',
      startRaw: '',
      endRaw: '',
      startEpoch: Date.parse('2026-11-30T17:00:00Z'),
      endEpoch: Date.parse('2026-11-30T17:30:00Z'),
      aiPrompts: [],
    },
    {
      title: 'Design review',
      startTime: '2:00 PM',
      endTime: '3:00 PM',
      startRaw: '',
      endRaw: '',
      startEpoch: Date.parse('2026-11-30T22:00:00Z'),
      endEpoch: Date.parse('2026-11-30T23:00:00Z'),
      aiPrompts: ['Prepare agenda'],
    },
  ];
  assert.equal(isEventPast(events[0], nowMs), true);
  assert.equal(isEventPast(events[1], nowMs), false);
  assert.deepEqual(summarizeCalendar(events, nowMs), {
    pastCount: 1,
    upcomingCount: 1,
    nowDividerAfterIndex: 0,
  });
});

test('formatWeatherMeta uses °C for Canada and °F for United States', () => {
  const ca = formatWeatherMeta({
    available: true,
    location: { name: 'Victoria', region: 'BC', country: 'Canada' },
    current: {
      tempC: 8,
      tempF: 46,
      apparentC: 6,
      code: 2,
      description: 'Partly cloudy',
      icon: '',
      windKph: 12,
      humidity: 78,
      isDay: true,
    },
    today: { maxC: 10, minC: 4, maxF: 50, minF: 39 },
  });
  assert.deepEqual(ca, {
    locationLabel: 'Victoria, BC',
    currentText: '8° Partly cloudy',
    highLowText: 'H 10° L 4°',
    iconKind: 'cloud-sun',
  });

  const us = formatWeatherMeta({
    available: true,
    location: { name: 'Seattle', region: 'WA', country: 'United States' },
    current: {
      tempC: 10,
      tempF: 50,
      apparentC: 9,
      code: 61,
      description: 'Light rain',
      icon: '',
      windKph: 10,
      humidity: 85,
      isDay: false,
    },
    today: { maxC: 12, minC: 6, maxF: 54, minF: 43 },
  });
  assert.equal(us?.currentText, '50° Light rain');
  assert.equal(us?.highLowText, 'H 54° L 43°');
  assert.equal(weatherIconKind(61, false), 'rain');
});
