package de.farsightcda.voxpane

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.net.Uri
import android.webkit.MimeTypeMap
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import java.io.File
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.view.HapticFeedbackConstants
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.Command
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.ByteArrayOutputStream
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlin.concurrent.thread

@TauriPlugin(permissions = [Permission(alias = "mic", strings = [Manifest.permission.RECORD_AUDIO])])
class VoicePlugin(private val host: Activity) : Plugin(host) {
    private lateinit var settingsBack: OnBackPressedCallback

    override fun load(webView: WebView) {
        settingsBack = object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript("window.dispatchEvent(new Event('settings-back'))", null)
            }
        }
    }

    @Command
    fun settingsVisible(invoke: Invoke) {
        val visible = invoke.getArgs().getBoolean("visible")
        host.runOnUiThread {
            // Register last, ahead of Tauri's WebView history handler, only in Settings.
            settingsBack.remove()
            if (visible) {
                val activity = host as AppCompatActivity
                activity.onBackPressedDispatcher.addCallback(activity, settingsBack)
            }
            invoke.resolve()
        }
    }

    @Command
    fun browser(invoke: Invoke) {
        val uri = Uri.parse(invoke.getArgs().getString("url"))
        if (uri.scheme !in listOf("https", "http") || uri.host.isNullOrEmpty() || uri.userInfo != null) {
            invoke.reject("Unsupported link.")
            return
        }
        host.runOnUiThread {
            try {
                host.startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
                invoke.resolve()
            } catch (_: Exception) {
                invoke.reject("No browser available.")
            }
        }
    }

    @Command
    fun saveFile(invoke: Invoke) {
        val name = invoke.getArgs().getString("name")
        val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase())
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = mime ?: "application/octet-stream"
            putExtra(Intent.EXTRA_TITLE, name)
        }
        startActivityForResult(invoke, intent, "destination")
    }

    @ActivityCallback
    fun destination(invoke: Invoke, result: ActivityResult) {
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null || uri.scheme != "content") {
            invoke.resolve(JSObject().put("saved", false))
            return
        }
        val name = invoke.getArgs().getString("name")
        thread {
            try {
                File(host.cacheDir, "voxpane-download.tmp").inputStream().use { input ->
                    checkNotNull(host.contentResolver.openOutputStream(uri, "wt")).use { input.copyTo(it) }
                }
                invoke.resolve(JSObject().put("saved", true))
            } catch (_: Exception) {
                invoke.reject("Could not save the file. Check free space and destination.")
                return@thread
            }
            if (name.endsWith(".apk", ignoreCase = true)) host.runOnUiThread {
                if (host.isFinishing || host.isDestroyed) return@runOnUiThread
                AlertDialog.Builder(host)
                    .setTitle("Open Android installer?")
                    .setMessage("$name was saved. Only install apps from sources you trust.")
                    .setNegativeButton("Close", null)
                    .setPositiveButton("Open installer") { _, _ ->
                        try {
                            host.startActivity(Intent(Intent.ACTION_VIEW).apply {
                                setDataAndType(uri, "application/vnd.android.package-archive")
                                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                            })
                        } catch (_: Exception) {
                            android.widget.Toast.makeText(host, "Open the saved APK in Files.", android.widget.Toast.LENGTH_LONG).show()
                        }
                    }.show()
            }
        }
    }

    private val prefs = host.getSharedPreferences("voxpane", Activity.MODE_PRIVATE)
    // Pairing clears the credential store. Device and server preferences survive it.
    private val settings = host.getSharedPreferences("voxpane.settings", Activity.MODE_PRIVATE)

    @Command
    fun loadSettings(invoke: Invoke) {
        val server = invoke.getArgs().getString("server")
        val result = JSObject()
        result.put("model", settings.getString("model:$server", ""))
        if (settings.contains("micX") && settings.contains("micY")) {
            result.put("dock", JSObject().put("x", settings.getFloat("micX", 1f))
                .put("y", settings.getFloat("micY", 1f)))
        }
        invoke.resolve(result)
    }

    @Command
    fun saveModel(invoke: Invoke) {
        val args = invoke.getArgs()
        settings.edit().putString("model:" + args.getString("server"), args.getString("model")).apply()
        invoke.resolve()
    }

    @Command
    fun saveDock(invoke: Invoke) {
        val args = invoke.getArgs()
        settings.edit().putFloat("micX", args.getDouble("x").toFloat().coerceIn(0f, 1f))
            .putFloat("micY", args.getDouble("y").toFloat().coerceIn(0f, 1f)).apply()
        invoke.resolve()
    }
    private val alias = "voxpane.pairing"
    private var active: Capture? = null
    private var prepared: AudioRecord? = null

    @Command
    fun permission(invoke: Invoke) {
        if (allowed()) prepare(invoke)
        else requestPermissionForAlias("mic", invoke, "permissionResult")
    }

    private fun allowed() =
        host.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    @PermissionCallback
    fun permissionResult(invoke: Invoke) {
        if (allowed()) prepare(invoke)
        else invoke.reject("Enable microphone access in Android settings.")
    }

    // Keep at most two minutes of mono 16 kHz PCM in memory. Never write a recording to disk.
    private class Capture(private val recorder: AudioRecord, private val started: Invoke,
                          private val onReady: () -> Unit) {
        private val data = ByteArrayOutputStream()
        @Volatile private var running = true
        private var failed = false
        private val worker = thread(name = "Voxpane microphone") {
            try {
                android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_AUDIO)
                val buffer = ByteArray(320)
                while (running && data.size() < 120 * 32000) {
                    val count = recorder.read(buffer, 0, buffer.size)
                    if (count <= 0) {
                        failed = true
                        break
                    }
                    data.write(buffer, 0, count)
                    if (data.size() == count) {
                        started.resolve()
                        onReady()
                    }
                }
            } catch (_: Exception) {
                failed = true
            } finally {
                recorder.release()
                if (data.size() == 0) started.reject("Microphone did not start.")
            }
        }

        fun finish(): ByteArray {
            running = false
            worker.join(1000)
            check(!worker.isAlive && !failed && data.size() >= 6400)
            return data.toByteArray()
        }

        fun cancel() {
            running = false
            runCatching { recorder.stop() }
        }
    }

    private fun createRecorder(): AudioRecord {
        val channel = AudioFormat.CHANNEL_IN_MONO
        val format = AudioFormat.ENCODING_PCM_16BIT
        return AudioRecord(MediaRecorder.AudioSource.MIC, 16000, channel, format,
            maxOf(3200, AudioRecord.getMinBufferSize(16000, channel, format))).also {
            if (it.state != AudioRecord.STATE_INITIALIZED) {
                it.release()
                error("AudioRecord unavailable")
            }
        }
    }

    // Allocate before the gesture, but never start audio capture until pointer down.
    @Synchronized
    private fun prepare(invoke: Invoke) {
        try {
            if (prepared == null && active == null) prepared = createRecorder()
            invoke.resolve()
        } catch (_: Exception) {
            invoke.reject("Cannot prepare the microphone.")
        }
    }

    @Command
    @Synchronized
    fun start(invoke: Invoke) {
        if (!allowed() || active != null || !host.hasWindowFocus()) {
            invoke.reject("Microphone unavailable.")
            return
        }
        var recorder: AudioRecord? = null
        try {
            recorder = prepared ?: createRecorder()
            prepared = null
            recorder.startRecording()
            check(recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING)
            active = Capture(recorder, invoke) {
                host.runOnUiThread {
                    if (active != null && host.hasWindowFocus()) {
                        host.window.decorView.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
                    }
                }
            }
        } catch (_: Exception) {
            recorder?.release()
            invoke.reject("Cannot start microphone. Check microphone permissions.")
        }
    }

    @Synchronized
    private fun take(): Capture? = active.also { active = null }

    @Synchronized
    private fun release() {
        take()?.cancel()
        prepared?.release()
        prepared = null
    }

    override fun onPause(activity: AppCompatActivity) { release() }

    @Command
    fun cancel(invoke: Invoke) {
        take()?.cancel()
        invoke.resolve()
    }

    @Command
    fun warmup(invoke: Invoke) {
        if (allowed() && host.hasWindowFocus()) prepare(invoke)
        else invoke.resolve()
    }

    @Command
    fun finish(invoke: Invoke) {
        val recording = take()
        thread {
            try {
                val bytes = checkNotNull(recording).finish()
                invoke.resolve(JSObject().put("pcm", Base64.encodeToString(bytes, Base64.NO_WRAP)))
            } catch (_: Exception) {
                invoke.reject("Recording interrupted or too short.")
            }
        }
    }

    @Command
    fun store(invoke: Invoke) {
        try {
            val key = KeyGenerator.getInstance("AES", "AndroidKeyStore").apply {
                init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256).build())
            }.generateKey()
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key)
            val data = cipher.iv + cipher.doFinal(invoke.getRawArgs().toByteArray())
            check(prefs.edit().putString("connection", Base64.encodeToString(data, Base64.NO_WRAP)).commit())
            invoke.resolve()
        } catch (_: Exception) {
            invoke.reject("Could not save this connection securely.")
        }
    }

    @Command
    fun loadConnection(invoke: Invoke) {
        val saved = prefs.getString("connection", null)
        if (saved == null) {
            invoke.resolve(JSObject())
            return
        }
        try {
            val bytes = Base64.decode(saved, Base64.NO_WRAP)
            val key = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.getKey(alias, null) as SecretKey
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 0, 12))
            invoke.resolve(JSObject(String(cipher.doFinal(bytes, 12, bytes.size - 12))))
        } catch (_: Exception) {
            invoke.reject("Cannot unlock this connection. Pair again.")
        }
    }

    @Command
    fun forget(invoke: Invoke) {
        release()
        try {
            check(prefs.edit().clear().commit())
            KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.deleteEntry(alias)
            invoke.resolve()
        } catch (_: Exception) {
            invoke.reject("Could not clear the saved connection.")
        }
    }
}
