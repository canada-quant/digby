/**
 * Android widget events (react-native-android-widget headless task): added,
 * periodic update (every 30 minutes — Android's floor), resized, deleted.
 * Every event re-renders from the stored snapshot; the data itself is
 * refreshed by the app (foreground, after relevant pushes, background task).
 */

import type { WidgetTaskHandlerProps } from 'react-native-android-widget';
import { renderAgentWidget, widgetAgentKey } from './agent-widget-render';
import { writeSharedString } from '../lib/widget-storage';

export async function widgetTaskHandler(props: WidgetTaskHandlerProps): Promise<void> {
  switch (props.widgetAction) {
    case 'WIDGET_DELETED':
      writeSharedString(widgetAgentKey(props.widgetInfo.widgetId), null);
      return;
    case 'WIDGET_ADDED':
    case 'WIDGET_UPDATE':
    case 'WIDGET_RESIZED':
    case 'WIDGET_CLICK':
    default:
      props.renderWidget(renderAgentWidget(props.widgetInfo.widgetId));
  }
}
