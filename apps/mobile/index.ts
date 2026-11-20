/**
 * App entry (SUP-8). Background tasks must be defined at module scope BEFORE
 * the app renders (TaskManager), and the Android widget renderer / its
 * configuration screen must be registered with AppRegistry — so this file runs
 * first, then hands over to expo-router.
 */

import { Platform } from 'react-native';
import './lib/background';
import 'expo-router/entry';

if (Platform.OS === 'android') {
  // Lazy-required so iOS never loads the Android widget library.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const widgets = require('react-native-android-widget') as typeof import('react-native-android-widget');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { widgetTaskHandler } = require('./widgets/widget-task-handler') as typeof import('./widgets/widget-task-handler');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { WidgetConfigScreen } = require('./widgets/widget-config-screen') as typeof import('./widgets/widget-config-screen');
  widgets.registerWidgetTaskHandler(widgetTaskHandler);
  widgets.registerWidgetConfigurationScreen(WidgetConfigScreen);
}
