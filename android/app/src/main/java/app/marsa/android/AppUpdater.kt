package app.marsa.android

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * In-app update: downloads the new version's APK from the app's GitHub release into the cache,
 * checks its SHA-256, and hands it to the system installer — no trip through the browser.
 * Progress and the outcome go to the page as JSON events (window.__harborUpdateEvent):
 *   {"type":"progress","percent":42,"downloaded":…,"total":…}
 *   {"type":"installing"}    the system installer is opening
 *   {"type":"permission"}    Marsa may not install apps yet; the system screen for allowing
 *                            it was opened and the APK is kept, so [install] can retry
 *   {"type":"error","code":"network"|"checksum"|"size"|"http"|"url"|"install","message":…}
 *
 * Only GitHub hosts are accepted, for the first URL and every redirect (release assets
 * redirect to objects.githubusercontent.com).
 */
class AppUpdater(private val context: Context, private val send: (String) -> Unit) {
    @Volatile private var running = false
    /** The system installer was opened; if the user comes back without installing, say so. */
    @Volatile private var installLaunched = false

    fun onResumed() {
        if (installLaunched) {
            installLaunched = false
            event("returned")
        }
    }

    private val dir: File get() = File(context.cacheDir, "update")
    private val apk: File get() = File(dir, "marsa-update.apk")

    /** Starts the download on its own thread. False when one is already running or the URL
     *  is not an allowed GitHub https URL. */
    fun download(url: String, sha256: String, size: Long): Boolean {
        if (running) return false
        if (!allowed(url)) {
            event("error", "code" to "url", "message" to "update URL is not a GitHub https URL")
            return false
        }
        running = true
        Thread {
            try {
                fetch(url, sha256.trim().lowercase(), size)
                install()
            } catch (e: UpdateFailed) {
                Log.w(TAG, "update failed: ${e.code} ${e.message}")
                event("error", "code" to e.code, "message" to (e.message ?: e.code))
            } catch (e: Exception) {
                Log.w(TAG, "update download failed", e)
                event("error", "code" to "network", "message" to (e.message ?: e.javaClass.simpleName))
            } finally {
                running = false
            }
        }.apply { isDaemon = true; name = "marsa-update" }.start()
        return true
    }

    /**
     * Opens the system installer for the downloaded APK. When Marsa isn't allowed to install
     * apps yet, opens the system screen for allowing it instead and says so (the APK stays,
     * so tapping Update again after allowing installs without downloading again).
     * False when there is no downloaded APK.
     */
    fun install(): Boolean {
        val file = apk
        if (!file.isFile || file.length() == 0L) return false
        if (Build.VERSION.SDK_INT >= 26 && !context.packageManager.canRequestPackageInstalls()) {
            try {
                context.startActivity(
                    Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + context.packageName))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
            } catch (e: Exception) {
                Log.w(TAG, "no unknown-sources screen", e)
            }
            event("permission")
            return true
        }
        return try {
            val uri = FileProvider.getUriForFile(context, context.packageName + ".fileprovider", file)
            context.startActivity(
                Intent(Intent.ACTION_VIEW)
                    .setDataAndType(uri, "application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK),
            )
            installLaunched = true
            event("installing")
            true
        } catch (e: Exception) {
            Log.w(TAG, "installer would not open", e)
            event("error", "code" to "install", "message" to (e.message ?: e.javaClass.simpleName))
            false
        }
    }

    private class UpdateFailed(val code: String, message: String) : Exception(message)

    private fun fetch(startUrl: String, sha256: String, size: Long) {
        dir.mkdirs()
        val part = File(dir, "marsa-update.apk.part")
        part.delete()
        var url = startUrl
        var redirects = 0
        while (true) {
            val conn = (URL(url).openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = 20_000
                readTimeout = 60_000
                setRequestProperty("Accept", "application/vnd.android.package-archive")
            }
            try {
                val status = conn.responseCode
                if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                    val next = conn.getHeaderField("Location") ?: throw UpdateFailed("http", "redirect without a target")
                    if (++redirects > 5) throw UpdateFailed("http", "too many redirects")
                    val resolved = URL(URL(url), next).toString()
                    if (!allowed(resolved)) throw UpdateFailed("url", "redirect leaves GitHub: $resolved")
                    url = resolved
                    continue
                }
                if (status != 200) throw UpdateFailed("http", "GitHub answered HTTP $status")
                val total = if (size > 0) size else conn.contentLengthLong
                val digest = MessageDigest.getInstance("SHA-256")
                var downloaded = 0L
                var lastPercent = -1
                var lastAt = 0L
                conn.inputStream.use { input ->
                    part.outputStream().use { out ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            val n = input.read(buf)
                            if (n < 0) break
                            out.write(buf, 0, n)
                            digest.update(buf, 0, n)
                            downloaded += n
                            val percent = if (total > 0) ((downloaded * 100) / total).toInt().coerceIn(0, 100) else -1
                            val now = System.currentTimeMillis()
                            if (percent != lastPercent && now - lastAt >= 200) {
                                lastPercent = percent
                                lastAt = now
                                event("progress", "percent" to percent, "downloaded" to downloaded, "total" to total)
                            }
                        }
                    }
                }
                if (size > 0 && downloaded != size) {
                    part.delete()
                    throw UpdateFailed("size", "downloaded $downloaded of $size bytes")
                }
                if (sha256.isNotEmpty()) {
                    val got = digest.digest().joinToString("") { "%02x".format(it) }
                    if (got != sha256) {
                        part.delete()
                        throw UpdateFailed("checksum", "SHA-256 mismatch")
                    }
                }
                apk.delete()
                if (!part.renameTo(apk)) throw UpdateFailed("install", "could not keep the downloaded APK")
                event("progress", "percent" to 100, "downloaded" to downloaded, "total" to if (total > 0) total else downloaded)
                return
            } finally {
                conn.disconnect()
            }
        }
    }

    private fun event(type: String, vararg fields: Pair<String, Any>) {
        val o = JSONObject().put("type", type)
        for ((k, v) in fields) o.put(k, v)
        send(o.toString())
    }

    companion object {
        private const val TAG = "Harbor"

        /** https on github.com or a githubusercontent.com host, nothing else. */
        fun allowed(url: String): Boolean = try {
            val u = URL(url)
            val host = u.host.lowercase()
            u.protocol == "https" && (host == "github.com" || host == "githubusercontent.com" || host.endsWith(".githubusercontent.com"))
        } catch (_: Exception) {
            false
        }
    }
}
