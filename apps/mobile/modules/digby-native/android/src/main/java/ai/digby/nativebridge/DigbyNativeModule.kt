package ai.digby.nativebridge

import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Build
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * SUP-8 — the two Android pieces no maintained SDK 57 library covers:
 *
 *  1. Widget storage: SharedPreferences ("digby.widget", MODE_PRIVATE) holding
 *     the counts-only widget snapshot (lib/widget-snapshot.ts). The widget is
 *     rendered by the app's own headless JS (react-native-android-widget), which
 *     reads it back through getSharedString. NO SECRETS go here — the refresh
 *     token stays in expo-secure-store (Keystore).
 *  2. Dynamic launcher shortcuts for pinned agents (ShortcutManager, API 25+).
 *     Each opens a digby://agent/<id> deep link; a shortcut only navigates.
 *     The static shortcuts (New chat, Approvals) are declared in the manifest by
 *     plugins/with-android-shortcuts.js.
 */
class DigbyNativeModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private fun prefs() = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

  override fun definition() = ModuleDefinition {
    Name("DigbyNative")

    Function("setSharedString") { key: String, value: String? ->
      val editor = prefs().edit()
      if (value == null) editor.remove(key) else editor.putString(key, value)
      editor.apply()
    }

    Function("getSharedString") { key: String ->
      prefs().getString(key, null)
    }

    Function("setAgentShortcuts") { items: List<Map<String, String>> ->
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N_MR1) return@Function false
      val manager = context.getSystemService(ShortcutManager::class.java) ?: return@Function false
      val max = manager.maxShortcutCountPerActivity
      val icon = Icon.createWithResource(context, context.applicationInfo.icon)
      val shortcuts = items.mapNotNull { item ->
        val id = item["id"] ?: return@mapNotNull null
        val url = item["url"] ?: return@mapNotNull null
        // Only our own scheme: a shortcut can never launch anything else.
        if (!url.startsWith("digby://agent/")) return@mapNotNull null
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).setPackage(context.packageName)
        ShortcutInfo.Builder(context, id)
          .setShortLabel(item["shortLabel"] ?: id)
          .setLongLabel(item["longLabel"] ?: item["shortLabel"] ?: id)
          .setIcon(icon)
          .setIntent(intent)
          .build()
      }.take(maxOf(0, max - STATIC_SHORTCUTS))
      manager.dynamicShortcuts = shortcuts
      true
    }

    Function("clearAgentShortcuts") {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N_MR1) {
        context.getSystemService(ShortcutManager::class.java)?.removeAllDynamicShortcuts()
      }
    }
  }

  companion object {
    const val PREFS_NAME = "digby.widget"
    /** New chat + Approvals, from res/xml/digby_shortcuts.xml. */
    const val STATIC_SHORTCUTS = 2
  }
}
