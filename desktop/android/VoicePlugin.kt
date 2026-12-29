package de.farsightcda.voxpane

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.provider.MediaStore
import android.provider.OpenableColumns
import androidx.core.content.FileProvider
import android.net.Uri
import android.webkit.MimeTypeMap
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts.PickMultipleVisualMedia
import androidx.activity.result.contract.ActivityResultContracts.PickVisualMedia
import app.tauri.annotation.ActivityCallback
import android.provider.DocumentsContract
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import androidx.lifecycle.lifecycleScope
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import kotlinx.coroutines.launch
import android.util.Base64
import android.view.HapticFeedbackConstants
import android.view.WindowManager
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import kotlin.concurrent.thread
import kotlin.math.roundToInt

private const val MAX_ATTACHMENT_BYTES = 64 * 1024 * 1024

@InvokeArg
class StartArgs {
    lateinit var channel: Channel
}

@TauriPlugin(permissions = [Permission(alias = "mic", strings = [Manifest.permission.RECORD_AUDIO])])
class VoicePlugin(private val host: Activity) : Plugin(host) {
    private lateinit var settingsBack: OnBackPressedCallback
    private lateinit var answerView: WebView

    override fun load(webView: WebView) {
        answerView = webView
        // Pinching enlarges the answer in zoom.ts, never the whole app.
        webView.settings.setSupportZoom(false)
        settingsBack = object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript("window.dispatchEvent(new Event('settings-back'))", null)
            }
        }
    }

    // The shell hides its controls before requesting the visible iframe. Wait for
    // that DOM change to reach the compositor, then draw only the answer bounds.
    @Command
    fun answerPreview(invoke: Invoke) {
        val args = invoke.getArgs()
        val view = answerView
        host.runOnUiThread {
            view.postVisualStateCallback(0, object : WebView.VisualStateCallback() {
                override fun onComplete(requestId: Long) {
                    try {
                        fun edge(key: String, extent: Int) =
                            (args.getDouble(key) * extent).roundToInt().coerceIn(0, extent)
                        val x = edge("left", view.width)
                        val y = edge("top", view.height)
                        val width = edge("right", view.width) - x
                        val height = edge("bottom", view.height) - y
                        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
                        val canvas = Canvas(bitmap)
                        canvas.translate(-x.toFloat(), -y.toFloat())
                        view.draw(canvas)
                        thread {
                            try {
                                val png = ByteArrayOutputStream()
                                check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, png))
                                invoke.resolve(JSObject().put("data", Base64.encodeToString(png.toByteArray(), Base64.NO_WRAP)))
                            } catch (_: Exception) {
                                invoke.reject("Could not encode the answer preview.")
                            } finally {
                                bitmap.recycle()
                            }
                        }
                    } catch (_: Exception) {
                        invoke.reject("Could not capture the answer.")
                    }
                }
            })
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

    private var photo: File? = null

    @Command
    fun camera(invoke: Invoke) {
        host.runOnUiThread {
            if (photo != null) {
                invoke.reject("Camera already open.")
                return@runOnUiThread
            }
            try {
                val file = File.createTempFile("photo-", ".jpg", host.cacheDir)
                photo = file
                val uri = FileProvider.getUriForFile(host, "${host.packageName}.fileprovider", file)
                val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE)
                    .putExtra(MediaStore.EXTRA_OUTPUT, uri)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
                startActivityForResult(invoke, intent, "captured")
            } catch (_: Exception) {
                photo?.delete()
                photo = null
                invoke.reject("Could not open the camera.")
            }
        }
    }

    @ActivityCallback
    fun captured(invoke: Invoke, result: ActivityResult) {
        val file = photo
        photo = null
        if (result.resultCode != Activity.RESULT_OK || file == null) {
            file?.delete()
            invoke.resolve(JSObject())
            return
        }
        thread {
            try {
                attach(invoke, file.name, file.inputStream())
            } catch (_: Exception) {
                invoke.reject("Could not read the photo.")
            } finally {
                file.delete()
            }
        }
    }

    @Command
    fun gallery(invoke: Invoke) {
        val limit = invoke.getArgs().getInt("limit")
        host.runOnUiThread {
            try {
                val request = PickVisualMediaRequest(PickVisualMedia.ImageOnly)
                // The multiple picker rejects a limit of one.
                val intent = if (limit > 1) PickMultipleVisualMedia(limit).createIntent(host, request)
                else PickVisualMedia().createIntent(host, request)
                startActivityForResult(invoke, intent, "picked")
            } catch (_: Exception) {
                invoke.reject("Could not open the gallery.")
            }
        }
    }

    @ActivityCallback
    fun picked(invoke: Invoke, result: ActivityResult) {
        val uris = PickMultipleVisualMedia().parseResult(result.resultCode, result.data)
        thread {
            try {
                val files = JSArray()
                var room = MAX_ATTACHMENT_BYTES
                for ((index, uri) in uris.withIndex()) {
                    val file = encode(imageName(uri, index), checkNotNull(host.contentResolver.openInputStream(uri)), room)
                    if (file == null) {
                        invoke.reject("Selected photos exceed 64 MiB.")
                        return@thread
                    }
                    room -= file.getInt("size")
                    files.put(file)
                }
                invoke.resolve(JSObject().put("files", files))
            } catch (_: Exception) {
                invoke.reject("Could not read the selected photos.")
            }
        }
    }

    private fun imageName(uri: Uri, index: Int): String {
        val resolver = host.contentResolver
        val name = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
            ?.use { if (it.moveToFirst()) it.getString(0) else null }
        if (!name.isNullOrEmpty()) return name
        val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(resolver.getType(uri)) ?: "img"
        return "gallery-${System.currentTimeMillis()}-$index.$ext"
    }

    @Command
    fun clipboard(invoke: Invoke) {
        thread {
            try {
                val clip = host.getSystemService(ClipboardManager::class.java)?.primaryClip
                val item = clip?.takeIf { it.itemCount > 0 }?.getItemAt(0)
                val uri = item?.uri
                val name = "clipboard-${System.currentTimeMillis()}"
                val text = item?.text?.toString()
                if (uri?.scheme == "content") {
                    val resolver = host.contentResolver
                    val mime = resolver.getType(uri)
                    if (mime != null && mime.startsWith("image/")) {
                        val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime) ?: "img"
                        attach(invoke, "$name.$ext", checkNotNull(resolver.openInputStream(uri)))
                        return@thread
                    }
                }
                if (!text.isNullOrEmpty()) attach(invoke, "$name.txt", text.byteInputStream())
                else invoke.reject("Copy an image or text first.")
            } catch (_: Exception) {
                invoke.reject("Could not read the clipboard.")
            }
        }
    }

    @Command
    fun clipboardText(invoke: Invoke) {
        host.runOnUiThread {
            val clip = host.getSystemService(ClipboardManager::class.java)?.primaryClip
            val item = clip?.takeIf { it.itemCount > 0 }?.getItemAt(0)
            invoke.resolve(JSObject().put("text", item?.text?.toString().orEmpty()))
        }
    }

    // Google Play services show the camera, so the app needs no permission for it.
    @Command
    fun scan(invoke: Invoke) {
        host.runOnUiThread {
            val unavailable = "The scanner isn’t available. Paste the link instead."
            try {
                val options = GmsBarcodeScannerOptions.Builder()
                    .setBarcodeFormats(Barcode.FORMAT_QR_CODE).enableAutoZoom().build()
                GmsBarcodeScanning.getClient(host, options).startScan()
                    .addOnSuccessListener { invoke.resolve(JSObject().put("text", it.rawValue.orEmpty())) }
                    .addOnCanceledListener { invoke.resolve(JSObject()) }
                    .addOnFailureListener { invoke.reject(unavailable) }
            } catch (_: Exception) {
                invoke.reject(unavailable)
            }
        }
    }

    private fun attach(invoke: Invoke, name: String, input: InputStream) {
        val file = encode(name, input, MAX_ATTACHMENT_BYTES)
        if (file == null) invoke.reject("Attachment exceeds 64 MiB.")
        else invoke.resolve(file)
    }

    /** Returns null when the input is larger than [limit] bytes. */
    private fun encode(name: String, input: InputStream, limit: Int): JSObject? {
        val output = ByteArrayOutputStream()
        input.use {
            val buffer = ByteArray(8192)
            while (true) {
                val count = it.read(buffer)
                if (count < 0) break
                if (output.size() + count > limit) return null
                output.write(buffer, 0, count)
            }
        }
        check(output.size() > 0)
        return JSObject().put("name", name).put("size", output.size())
            .put("data", Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP))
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

    @Volatile private var destinationFile: Pair<Uri, String>? = null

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
                val descriptor = checkNotNull(host.contentResolver.openFileDescriptor(uri, "wt"))
                destinationFile = uri to name
                invoke.resolve(JSObject().put("fd", descriptor.detachFd()))
            } catch (_: Exception) {
                destinationFile = null
                runCatching { DocumentsContract.deleteDocument(host.contentResolver, uri) }
                invoke.reject("Could not save the file. Check free space and destination.")
            }
        }
    }

    @Command
    fun finishSave(invoke: Invoke) {
        val (uri, name) = destinationFile ?: return invoke.reject("Missing destination")
        destinationFile = null
        val success = invoke.getArgs().getBoolean("success")
        thread {
            if (!success) {
                runCatching { DocumentsContract.deleteDocument(host.contentResolver, uri) }
                invoke.resolve(JSObject().put("saved", false))
                return@thread
            }
            invoke.resolve(JSObject().put("saved", true))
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

    private val vault by lazy { ConnectionVault(host as MainActivity) }
    private val settings = host.getSharedPreferences("voxpane.settings", Activity.MODE_PRIVATE)

    @Command
    fun loadSettings(invoke: Invoke) {
        val server = invoke.getArgs().getString("server")
        val result = JSObject()
        result.put("model", settings.getString("model:$server", ""))
        result.put("listeningModel", settings.getString("listeningModel:$server", ""))
        result.put("quality", settings.getString("quality", "medium"))
        if (settings.contains("micX") && settings.contains("micY")) {
            result.put("dock", JSObject().put("x", settings.getFloat("micX", 1f))
                .put("y", settings.getFloat("micY", 1f)))
        }
        invoke.resolve(result)
    }

    @Command
    fun saveModel(invoke: Invoke) {
        val args = invoke.getArgs()
        val key = if (args.optBoolean("listener")) "listeningModel" else "model"
        settings.edit().putString("$key:" + args.getString("server"), args.getString("model")).apply()
        invoke.resolve()
    }

    @Command
    fun saveDock(invoke: Invoke) {
        val args = invoke.getArgs()
        settings.edit().putFloat("micX", args.getDouble("x").toFloat().coerceIn(0f, 1f))
            .putFloat("micY", args.getDouble("y").toFloat().coerceIn(0f, 1f)).apply()
        invoke.resolve()
    }

    @Command
    fun saveQuality(invoke: Invoke) {
        settings.edit().putString("quality", invoke.getArgs().getString("quality")).apply()
        invoke.resolve()
    }

    @Command
    fun haptic(invoke: Invoke) {
        host.runOnUiThread {
            host.window.decorView.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
            invoke.resolve()
        }
    }

    @Volatile private var active: Capture? = null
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

    // Hand mono PCM to Rust while recording. It stays in memory there and is never written to disk.
    private class Capture(private val recorder: AudioRecord, private val audio: Channel,
                          private val started: Invoke, private val onReady: () -> Unit) {
        private val part = ByteArrayOutputStream()
        private val lock = Any()
        private var discarded = false
        @Volatile private var running = true
        @Volatile private var failed = false
        private val worker = thread(name = "Voxpane microphone") {
            var ready = false
            try {
                android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_AUDIO)
                val buffer = ByteArray(recorder.sampleRate / 100 * 2) // 10 ms
                while (running) {
                    val count = recorder.read(buffer, 0, buffer.size)
                    if (count <= 0) {
                        failed = true
                        break
                    }
                    if (!ready) {
                        ready = true
                        started.resolve()
                        onReady()
                    }
                    part.write(buffer, 0, count)
                    if (part.size() >= buffer.size * 20) send()
                }
                send()
            } catch (_: Exception) {
                failed = true
            } finally {
                recorder.release()
                if (!ready) started.reject("Microphone did not start.")
            }
        }

        // Nothing may arrive after cancel() returned. The next recording uses the same channel.
        private fun send() = synchronized(lock) {
            if (!discarded) {
                audio.send(JSObject().put("rate", recorder.sampleRate)
                    .put("pcm", Base64.encodeToString(part.toByteArray(), Base64.NO_WRAP)))
                part.reset()
            }
        }

        // Stop listening, but keep what was said.
        fun pause() { running = false }

        fun finish() {
            running = false
            worker.join(1000)
            check(!worker.isAlive && !failed)
        }

        fun cancel() {
            synchronized(lock) { discarded = true }
            running = false
            runCatching { recorder.stop() }
        }
    }

    private fun createRecorder(invoke: Invoke): AudioRecord? {
        val channel = AudioFormat.CHANNEL_IN_MONO
        val format = AudioFormat.ENCODING_PCM_16BIT
        for (rate in intArrayOf(48000, 24000, 16000, 12000, 8000)) {
            val min = AudioRecord.getMinBufferSize(rate, channel, format)
            if (min <= 0) continue
            val recorder = try {
                AudioRecord(MediaRecorder.AudioSource.MIC, rate, channel, format, maxOf(rate / 5, min))
            } catch (_: IllegalArgumentException) {
                continue
            }
            if (recorder.state == AudioRecord.STATE_INITIALIZED && recorder.sampleRate == rate) return recorder
            recorder.release()
        }
        invoke.reject("Cannot open microphone at 48, 24, 16, 12 or 8 kHz for Opus. Try another microphone.")
        return null
    }

    // Allocate before the gesture, but never start audio capture until pointer down.
    @Synchronized
    private fun prepare(invoke: Invoke) {
        try {
            if (prepared == null && active == null) prepared = createRecorder(invoke) ?: return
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
            val channel = invoke.parseArgs(StartArgs::class.java).channel
            recorder = prepared ?: createRecorder(invoke) ?: return
            prepared = null
            recorder.startRecording()
            check(recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING)
            active = Capture(recorder, channel, invoke) {
                host.runOnUiThread {
                    if (active != null && host.hasWindowFocus()) {
                        host.window.decorView.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
                    }
                }
            }
            keepAwake()
        } catch (_: Exception) {
            recorder?.release()
            invoke.reject("Cannot start microphone. Check microphone permissions.")
        }
    }

    @Synchronized
    private fun take(): Capture? = active.also {
        active = null
        keepAwake()
    }

    // Nobody touches the screen during a locked recording. Turning it off would pause the app.
    private fun keepAwake() = host.runOnUiThread {
        if (active != null) host.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else host.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    @Synchronized
    private fun release() {
        take()?.cancel()
        prepared?.release()
        prepared = null
    }

    @Synchronized
    override fun onPause(activity: AppCompatActivity) {
        active?.pause()
        prepared?.release()
        prepared = null
    }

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
                checkNotNull(recording).finish()
                invoke.resolve()
            } catch (_: Exception) {
                invoke.reject("Recording interrupted.")
            }
        }
    }

    @Command
    fun profile(invoke: Invoke) {
        (host as MainActivity).lifecycleScope.launch {
            try {
                val args = invoke.getArgs()
                if (args.getString("action") == "remove") {
                    release()
                    // Android only exposes an app-wide WebView cache purge.
                    answerView.clearCache(true)
                }
                invoke.resolve(JSObject(vault.execute(args).toString()))
            } catch (e: Exception) {
                invoke.reject(vault.failure(e))
            }
        }
    }
}
