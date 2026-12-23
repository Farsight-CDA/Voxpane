package de.farsightcda.voxpane

import android.app.Dialog
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.nfc.NfcAdapter
import android.nfc.TagLostException
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.Window
import android.view.WindowManager
import android.view.autofill.AutofillManager
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import com.yubico.yubikit.android.YubiKitManager
import com.yubico.yubikit.android.transport.nfc.NfcConfiguration
import com.yubico.yubikit.android.transport.nfc.NfcNotAvailable
import com.yubico.yubikit.android.transport.nfc.NfcYubiKeyDevice
import com.yubico.yubikit.android.transport.usb.UsbConfiguration
import com.yubico.yubikit.core.YubiKeyDevice
import com.yubico.yubikit.core.application.CommandState
import com.yubico.yubikit.core.fido.CtapException
import com.yubico.yubikit.fido.client.AuthInvalidClientError
import com.yubico.yubikit.fido.client.ClientError
import com.yubico.yubikit.fido.client.Ctap2Client
import com.yubico.yubikit.fido.client.WebAuthnClient
import com.yubico.yubikit.fido.client.clientdata.ClientDataProvider
import com.yubico.yubikit.fido.webauthn.PublicKeyCredentialCreationOptions
import com.yubico.yubikit.fido.webauthn.PublicKeyCredentialRequestOptions
import com.yubico.yubikit.fido.webauthn.SerializationType
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.job
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException

private fun unpack(value: Any): Any = when (value) {
    is JSONObject -> options(value)
    is JSONArray -> (0 until value.length()).map { unpack(value.get(it)) }
    else -> value
}

private fun options(obj: JSONObject): Map<String, Any> =
    obj.keys().asSequence().associateWith { unpack(obj.get(it)) }

// Keep the same WebAuthn origin, credential and PRF inputs across both transports.
internal class SecurityKey(
    private val client: Ctap2Client,
    private val pin: CharArray,
    private val command: CommandState,
    private val progress: (String) -> Unit
) {
    fun request(request: String, register: Boolean): String {
        progress(if (register) "Registering" else "Verifying")
        val obj = JSONObject(request)
        val data = JSONObject().put("type", if (register) "webauthn.create" else "webauthn.get")
            .put("challenge", obj.getString("challenge")).put("origin", "https://$RP")
        val provider = ClientDataProvider.fromClientDataJson(data.toString().toByteArray())
        val result = if (register) {
            client.makeCredential(provider, PublicKeyCredentialCreationOptions.fromMap(options(obj)),
                RP, pin, null, command)
        } else {
            client.getAssertion(provider, PublicKeyCredentialRequestOptions.fromMap(options(obj)),
                RP, pin, command)
        }
        return JSONObject(result.toMap(SerializationType.JSON)).toString()
    }
}

private class KeyDialog(host: MainActivity, title: String, hint: String) : Dialog(host) {
    val message: TextView
    val stage: TextView

    init {
        requestWindowFeature(Window.FEATURE_NO_TITLE)
        setContentView(R.layout.key_dialog)
        window?.apply {
            setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
            setDimAmount(0.7f)
            val metrics = host.resources.displayMetrics
            val width = minOf(380f, host.resources.configuration.screenWidthDp - 32f)
            setLayout((width * metrics.density).toInt(), WindowManager.LayoutParams.WRAP_CONTENT)
        }
        findViewById<TextView>(R.id.key_title).text = title
        message = findViewById(R.id.key_hint)
        message.text = hint
        stage = findViewById(R.id.key_stage)
        findViewById<View>(R.id.key_cancel).setOnClickListener { cancel() }
    }
}

private suspend fun readPin(host: MainActivity, register: Boolean): CharArray {
    val dialog = KeyDialog(host, if (register) "Set up YubiKey" else "Unlock with YubiKey",
        "Enter your security key’s FIDO2 PIN.")
    dialog.findViewById<View>(R.id.key_progress).visibility = View.GONE
    val field = dialog.findViewById<EditText>(R.id.key_pin).apply {
        visibility = View.VISIBLE
        imeOptions = EditorInfo.IME_ACTION_DONE or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
        if (Build.VERSION.SDK_INT >= 26) importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
        if (Build.VERSION.SDK_INT >= 29) importantForContentCapture = View.IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS
    }
    val confirmed = CompletableDeferred<Unit>()
    dialog.setOnDismissListener { confirmed.completeExceptionally(StorageError("YubiKey cancelled.")) }
    dialog.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
    dialog.window?.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE)
    try {
        val submit = dialog.findViewById<View>(R.id.key_continue)
        submit.visibility = View.VISIBLE
        submit.setOnClickListener {
            val text = field.text
            if (Character.codePointCount(text, 0, text.length) < 4) {
                dialog.message.text = "Enter at least four characters."
                dialog.message.setTextColor(Color.parseColor("#ffb1b1"))
            } else {
                confirmed.complete(Unit)
            }
        }
        field.setOnEditorActionListener { _, action, _ ->
            action == EditorInfo.IME_ACTION_DONE && submit.performClick()
        }
        field.requestFocus()
        dialog.show()
        confirmed.await()
        val text = field.text
        return CharArray(text.length) { text[it] }
    } finally {
        field.text.clear()
        if (Build.VERSION.SDK_INT >= 26) host.getSystemService(AutofillManager::class.java)?.cancel()
        dialog.dismiss()
    }
}

// Keep Android from dispatching the key's NDEF link while the connection
// proceeds. All state, including rediscovery after a brief gap, lives on main.
internal class KeyReader(
    private val host: MainActivity,
    private val manager: YubiKitManager
) : DefaultLifecycleObserver {
    private val main = Handler(Looper.getMainLooper())
    private val stop = Runnable { close() }
    private var latest: NfcYubiKeyDevice? = null
    private var finishing = false

    fun start(found: CompletableDeferred<YubiKeyDevice>) {
        host.keyReader?.close()
        host.keyReader = this
        host.lifecycle.addObserver(this)
        manager.startNfcDiscovery(NfcConfiguration().skipNdefCheck(true).timeout(10000)
            .handleUnavailableNfc(false), host) { device ->
            main.post {
                if (host.keyReader !== this) return@post
                latest = device
                if (finishing) awaitRemoval(device) else found.complete(device)
            }
        }
    }

    fun finish() {
        if (host.keyReader !== this) return
        val device = latest
        if (device == null || !host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
            close()
            return
        }
        finishing = true
        awaitRemoval(device)
        Toast.makeText(host, "You can remove your YubiKey now.", Toast.LENGTH_SHORT).show()
    }

    private fun awaitRemoval(device: NfcYubiKeyDevice) {
        main.removeCallbacks(stop)
        val removed = Runnable {
            main.post {
                // A new detection supersedes callbacks from the previous tag.
                if (host.keyReader === this && latest === device) main.postDelayed(stop, 1000)
            }
        }
        val ignored = runCatching {
            NfcAdapter.getDefaultAdapter(host)?.ignore(device.tag, 750, { removed.run() }, main)
        }.getOrNull()
        if (ignored != true) device.remove(removed)
    }

    override fun onPause(owner: LifecycleOwner) {
        if (finishing) close()
    }

    private fun close() {
        if (host.keyReader !== this) return
        host.keyReader = null
        main.removeCallbacks(stop)
        host.lifecycle.removeObserver(this)
        manager.stopNfcDiscovery(host)
    }
}

internal suspend fun <T> withSecurityKey(
    host: MainActivity, register: Boolean, action: suspend (SecurityKey) -> T
): T = coroutineScope {
    val operation = coroutineContext.job
    val command = CommandState()
    val manager = YubiKitManager(host)
    val reader = KeyReader(host, manager)
    var pin = CharArray(0)
    fun cancelRequest() {
        command.cancel()
        operation.cancel()
    }
    val found = CompletableDeferred<YubiKeyDevice>()
    val dialog = KeyDialog(host, "Connect your YubiKey",
        "Hold it against the back of your phone or connect it via USB-C.")
    dialog.setOnCancelListener { cancelRequest() }
    val lifecycle = object : DefaultLifecycleObserver {
        override fun onStop(owner: LifecycleOwner) { cancelRequest() }
    }
    var stage = "Waiting for key"
    host.lifecycle.addObserver(lifecycle)
    try {
        pin = readPin(host, register)
        dialog.show()
        manager.startUsbDiscovery(UsbConfiguration()) { found.complete(it) }
        try {
            reader.start(found)
        } catch (e: NfcNotAvailable) {
            dialog.message.text = if (e.isDisabled) "NFC is off. Enable it and retry, or connect via USB-C."
                else "NFC unavailable. Connect via USB-C."
        }
        val device = withTimeoutOrNull(60000) { found.await() }
            ?: throw StorageError("No YubiKey detected. Check NFC placement or connect via USB-C.")
        val nfc = device is NfcYubiKeyDevice
        fun progress(step: String) {
            operation.ensureActive()
            stage = "${if (nfc) "NFC" else "USB"} · $step"
            val message = if (nfc) "Keep the key still." else "Touch the key when it flashes."
            val label = "$stage…"
            host.runOnUiThread {
                if (dialog.isShowing) {
                    dialog.stage.text = label
                    dialog.message.text = message
                }
            }
        }
        progress("Connecting")
        withContext(Dispatchers.IO) {
            WebAuthnClient.create(device, null).use { client ->
                if (client !is Ctap2Client) throw StorageError("Enable FIDO2 on this YubiKey.")
                if (!client.isPinConfigured || client.session.cachedInfo.forcePinChange)
                    throw StorageError("Set or update the FIDO2 PIN in Yubico Authenticator first.")
                action(SecurityKey(client, pin, command, ::progress))
            }
        }
    } catch (e: Exception) {
        val ctap = generateSequence<Throwable>(e) { it.cause }.filterIsInstance<CtapException>().firstOrNull()
        val reason = when {
            e is StorageError -> throw e
            e is CancellationException -> "Cancelled."
            e is AuthInvalidClientError -> "Verification failed." +
                if (e.retries >= 0) " Attempts remaining: ${e.retries}." else ""
            ctap != null -> ctap.errorName
            e is TagLostException -> "NFC contact lost."
            e is IOException -> "Communication failed. Keep the key connected."
            e is ClientError -> e.errorCode.name
            else -> e.javaClass.simpleName
        }
        throw StorageError("YubiKey · $stage: $reason")
    } finally {
        command.cancel()
        pin.fill('\u0000')
        host.lifecycle.removeObserver(lifecycle)
        reader.finish()
        manager.stopUsbDiscovery()
        dialog.dismiss()
    }
}
