package ai.digby.nativebridge

import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import android.view.WindowManager
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Local Android Expo module for Digby:
 *
 *  1. Widget storage: SharedPreferences ("digby.widget", MODE_PRIVATE) holding
 *     the counts-only widget snapshot (lib/widget-snapshot.ts). NO SECRETS go
 *     here — the refresh token stays in expo-secure-store (Keystore).
 *  2. Dynamic launcher shortcuts for pinned agents (ShortcutManager, API 25+).
 *     Each opens a digby://agent/<id> deep link; a shortcut only navigates.
 *  3. Android Share Sheet (`ACTION_SEND`) intake: extracts shared text,
 *     subject, and `EXTRA_STREAM` content URI metadata (display name + size)
 *     so `app/share.tsx` can open directly into a New Side Chat or picked chat.
 */
class DigbyNativeModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  @Volatile
  private var pendingShareIntent: Map<String, Any?>? = null

  private fun prefs() = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

  private fun queryStreamMeta(uri: Uri): Pair<String?, Long?> {
    return try {
      context.contentResolver.query(
        uri,
        arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
        null,
        null,
        null
      )?.use { cursor ->
        if (!cursor.moveToFirst()) return Pair(null, null)
        val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
        val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
        val name = if (nameIdx >= 0 && !cursor.isNull(nameIdx)) cursor.getString(nameIdx) else null
        val size = if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) cursor.getLong(sizeIdx) else null
        Pair(name, size)
      } ?: Pair(null, null)
    } catch (_: Throwable) {
      Pair(null, null)
    }
  }

  @Suppress("DEPRECATION")
  private fun extractShareIntent(intent: Intent?): Map<String, Any?>? {
    if (intent == null) return null
    val action = intent.action ?: return null
    if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return null

    val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
    val subject = intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.toString()
    val title = intent.getCharSequenceExtra(Intent.EXTRA_TITLE)?.toString()
    val mimeType = intent.type

    val streamUri: Uri? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
    } else {
      intent.getParcelableExtra(Intent.EXTRA_STREAM)
    }

    val payload = mutableMapOf<String, Any?>(
      "action" to action,
      "type" to mimeType,
      "text" to text,
      "subject" to subject,
      "title" to title
    )

    if (streamUri != null) {
      val (name, size) = queryStreamMeta(streamUri)
      payload["streamUri"] = streamUri.toString()
      if (name != null) payload["streamName"] = name
      if (size != null && size >= 0L) payload["streamSize"] = size.toDouble()
    }

    if (action == Intent.ACTION_SEND_MULTIPLE) {
      val uris: ArrayList<Uri>? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
      } else {
        intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
      }
      if (!uris.isNullOrEmpty()) {
        payload["streamUris"] = uris.take(4).map { uri ->
          val (name, size) = queryStreamMeta(uri)
          mapOf(
            "uri" to uri.toString(),
            "mimeType" to (context.contentResolver.getType(uri) ?: mimeType),
            "fileName" to name,
            "sizeBytes" to (if (size != null && size >= 0L) size.toDouble() else null)
          )
        }
      }
    }

    val hasAny = !text.isNullOrBlank() || !subject.isNullOrBlank() || streamUri != null || payload.containsKey("streamUris")
    if (!hasAny) return null

    // Clear the action so foregrounding the activity later never re-triggers the same share.
    intent.action = null
    return payload
  }

  override fun definition() = ModuleDefinition {
    Name("DigbyNative")

    OnNewIntent { intent ->
      val extracted = extractShareIntent(intent)
      if (extracted != null) {
        pendingShareIntent = extracted
      }
    }

    Function("setSharedString") { key: String, value: String? ->
      val editor = prefs().edit()
      if (value == null) editor.remove(key) else editor.putString(key, value)
      editor.apply()
    }

    Function("getSharedString") { key: String ->
      prefs().getString(key, null)
    }

    Function("consumePendingShareIntent") {
      val queued = pendingShareIntent
      if (queued != null) {
        pendingShareIntent = null
        return@Function queued
      }
      extractShareIntent(appContext.currentActivity?.intent)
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

    Function("setKeepScreenAwake") { enabled: Boolean ->
      val activity = appContext.currentActivity
      if (activity != null) {
        activity.runOnUiThread {
          if (enabled) {
            activity.window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
          } else {
            activity.window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
          }
        }
      }
      Unit
    }

    Function("browserLoadUrl") { url: String ->
      val view = DigbyBrowserWebView.activeInstance
      if (view != null) {
        view.post { view.loadUrl(url) }
      }
      Unit
    }

    Function("browserGoBack") {
      val view = DigbyBrowserWebView.activeInstance
      if (view != null) {
        view.post { view.goBack() }
      }
      Unit
    }

    Function("browserGoForward") {
      val view = DigbyBrowserWebView.activeInstance
      if (view != null) {
        view.post { view.goForward() }
      }
      Unit
    }

    Function("browserReload") {
      val view = DigbyBrowserWebView.activeInstance
      if (view != null) {
        view.post { view.reload() }
      }
      Unit
    }

    Function("browserStopLoading") {
      val view = DigbyBrowserWebView.activeInstance
      if (view != null) {
        view.post { view.stopLoading() }
      }
      Unit
    }

    Function("browserExecuteAction") { cmdId: String, actionJson: String ->
      val view = DigbyBrowserWebView.activeInstance ?: return@Function false
      view.executeAgentAction(cmdId, actionJson)
      true
    }

    View(DigbyBrowserWebView::class) {
      Events("onStateChange", "onAgentResult", "onOAuthBlocked")

      Prop("desktopMode") { view: DigbyBrowserWebView, enabled: Boolean? ->
        view.setDesktopMode(enabled ?: false)
      }
    }
  }

  companion object {
    const val PREFS_NAME = "digby.widget"
    /** New chat + Approvals, from res/xml/digby_shortcuts.xml. */
    const val STATIC_SHORTCUTS = 2
  }
}
