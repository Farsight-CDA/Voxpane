package de.farsightcda.voxpane

import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.biometric.BiometricManager.Authenticators
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.credentials.CreatePublicKeyCredentialRequest
import androidx.credentials.CreatePublicKeyCredentialResponse
import androidx.credentials.CredentialManager
import androidx.credentials.GetCredentialRequest
import androidx.credentials.GetPublicKeyCredentialOption
import androidx.credentials.PublicKeyCredential
import kotlinx.coroutines.suspendCancellableCoroutine
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyStore
import java.security.SecureRandom
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal const val RP = "voxpane.farsight-cda.de"
private const val LEGACY = "voxpane.pairing"
private const val FLAGS = Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING
private fun ByteArray.encoded() = Base64.encodeToString(this, FLAGS)
private fun String.decoded() = Base64.decode(this, FLAGS)
private fun challenge() = ByteArray(32).also { SecureRandom().nextBytes(it) }.encoded()
private fun json(vararg entries: Pair<String, Any>) = JSONObject(mapOf(*entries))
private fun cipher() = Cipher.getInstance("AES/GCM/NoPadding")
private fun keystore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
internal class StorageError(message: String) : Exception(message)

// Only encrypted records and public profile labels persist. The Rust bridge
// consumes the unlocked token; no credential is returned to the WebView.
internal class ConnectionVault(private val host: MainActivity) {
    private val prefs = host.getSharedPreferences("voxpane", Context.MODE_PRIVATE)
    private val temporary = mutableMapOf<String, JSONObject>()

    private suspend fun authenticate(operation: Cipher): Cipher = suspendCancellableCoroutine { continuation ->
        val prompt = BiometricPrompt(host, ContextCompat.getMainExecutor(host),
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    if (continuation.isActive) continuation.resume(requireNotNull(result.cryptoObject?.cipher))
                }
                override fun onAuthenticationError(code: Int, message: CharSequence) {
                    if (continuation.isActive) continuation.resumeWithException(StorageError(message.toString()))
                }
            })
        val builder = BiometricPrompt.PromptInfo.Builder().setTitle("Unlock Voxpane")
        if (Build.VERSION.SDK_INT >= 30) {
            builder.setAllowedAuthenticators(Authenticators.BIOMETRIC_STRONG or Authenticators.DEVICE_CREDENTIAL)
        } else {
            builder.setAllowedAuthenticators(Authenticators.BIOMETRIC_STRONG).setNegativeButtonText("Cancel")
        }
        continuation.invokeOnCancellation { prompt.cancelAuthentication() }
        prompt.authenticate(builder.build(), BiometricPrompt.CryptoObject(operation))
    }

    private fun createKey(alias: String): SecretKey {
        val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256).setUserAuthenticationRequired(true)
        if (Build.VERSION.SDK_INT >= 30) {
            spec.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL)
        }
        return KeyGenerator.getInstance("AES", "AndroidKeyStore").apply { init(spec.build()) }.generateKey()
    }

    private suspend fun passkey(record: JSONObject, create: Boolean, key: SecurityKey? = null): SecretKey {
        val hardware = key != null
        val manager = if (hardware) null else CredentialManager.create(host)
        if (create) {
            val name = record.getString("name")
            val request = json(
                "challenge" to challenge(), "rp" to json("id" to RP, "name" to "Voxpane"),
                "user" to json("id" to challenge(), "name" to name, "displayName" to name),
                "pubKeyCredParams" to listOf(json("type" to "public-key", "alg" to -7)),
                "authenticatorSelection" to json("userVerification" to "required",
                    "residentKey" to if (hardware) "discouraged" else "required",
                    "requireResidentKey" to !hardware),
                "extensions" to json("prf" to JSONObject())
            ).toString()
            val response = if (key != null) key.request(request, true)
            else (manager!!.createCredential(host, CreatePublicKeyCredentialRequest(request))
                as CreatePublicKeyCredentialResponse).registrationResponseJson
            record.put("credential", JSONObject(response).getString("id")).put("salt", challenge())
        }
        // Require an actual assertion even when creation reports PRF support.
        val credential = record.getString("credential")
        val request = json(
            "challenge" to challenge(), "rpId" to RP, "userVerification" to "required",
            "allowCredentials" to listOf(json("type" to "public-key", "id" to credential)),
            "extensions" to json("prf" to json("eval" to json("first" to record.getString("salt"))))
        ).toString()
        val response = if (key != null) key.request(request, false)
        else (manager!!.getCredential(host, GetCredentialRequest(listOf(GetPublicKeyCredentialOption(request))))
            .credential as PublicKeyCredential).authenticationResponseJson
        val assertion = JSONObject(response)
        if (!assertion.getString("id").decoded().contentEquals(credential.decoded()))
            throw StorageError("Verification failed: different credential returned.")
        val auth = assertion.getJSONObject("response").getString("authenticatorData").decoded()
        if (auth.size < 37 || (auth[32].toInt() and 5) != 5)
            throw StorageError("Verification failed: user presence or PIN verification missing.")
        val secret = assertion.optJSONObject("clientExtensionResults")?.optJSONObject("prf")
            ?.optJSONObject("results")?.optString("first")?.decoded()
        if (secret?.size != 32) throw StorageError("This provider did not return a PRF key. Choose another method.")
        return try { SecretKeySpec(secret, "AES") } finally { secret.fill(0) }
    }

    private fun record(id: String) = JSONObject(requireNotNull(prefs.getString("profile:$id", null)))
    private fun aad(record: JSONObject) =
        "voxpane:1:${record.getString("id")}:${record.getString("mode")}".toByteArray()

    private suspend fun operation(record: JSONObject, encrypt: Boolean): Cipher {
        val device = record.getString("mode") == "device"
        val key = if (record.getString("mode") == "yubikey")
            withSecurityKey(host, encrypt) { passkey(record, encrypt, it) }
        else if (!device) passkey(record, encrypt)
        else if (encrypt) createKey(record.getString("alias"))
        else keystore().getKey(record.getString("alias"), null) as SecretKey
        val operation = cipher()
        if (encrypt) operation.init(Cipher.ENCRYPT_MODE, key)
        else operation.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, record.getString("iv").decoded()))
        val authorized = if (device) authenticate(operation) else operation
        authorized.updateAAD(aad(record))
        if (encrypt) record.put("iv", authorized.iv.encoded())
        return authorized
    }

    private fun erase(alias: String) {
        if (alias.isNotEmpty()) runCatching { keystore().deleteEntry(alias) }
    }

    private suspend fun save(id: String, mode: String, name: String, source: () -> JSONObject): JSONObject {
        require(mode in setOf("session", "device", "passkey", "yubikey"))
        val old = if (prefs.contains("profile:$id")) record(id).optString("alias") else ""
        val edit = prefs.edit()
        fun prepare(): JSONObject {
            val data = source()
            val label = name.trim().take(64).ifEmpty { data.getString("server") }
            return data.put("id", id).put("name", label).put("mode", mode)
        }
        val data: JSONObject
        if (mode == "session") {
            data = prepare()
            check(edit.remove("profile:$id").commit())
            temporary[id] = data
        } else {
            val next = json("id" to id, "mode" to mode)
            if (mode == "device") next.put("alias", "voxpane.${UUID.randomUUID()}")
            try {
                // Authenticate before reading a legacy automatically stored token.
                val device = if (mode == "device") operation(next, true) else null
                data = prepare()
                next.put("name", data.getString("name")).put("server", data.getString("server"))
                val encrypt = device ?: operation(next, true)
                val plain = data.toString().toByteArray()
                try {
                    next.put("data", encrypt.doFinal(plain).encoded())
                } finally { plain.fill(0) }
                if (id == "legacy") edit.remove("connection")
                check(edit.putString("profile:$id", next.toString()).commit())
            } catch (e: Exception) {
                erase(next.optString("alias"))
                throw e
            }
            temporary.remove(id)
            if (id == "legacy") erase(LEGACY)
        }
        erase(old)
        return data
    }

    private suspend fun open(id: String): JSONObject {
        temporary[id]?.let { return JSONObject(it.toString()) }
        if (id == "legacy" && prefs.contains("connection")) {
            // Migrate the previous automatic connection only after confirming
            // device authentication. Never return the old token on cancellation.
            return save(id, "device", "") {
                val bytes = Base64.decode(prefs.getString("connection", null), Base64.NO_WRAP)
                val decrypt = cipher()
                decrypt.init(Cipher.DECRYPT_MODE, keystore().getKey(LEGACY, null), GCMParameterSpec(128, bytes, 0, 12))
                val plain = decrypt.doFinal(bytes, 12, bytes.size - 12)
                try { JSONObject(String(plain)) } finally { plain.fill(0) }
            }
        }
        val stored = record(id)
        check(stored.getString("id") == id)
        val plain = operation(stored, false).doFinal(stored.getString("data").decoded())
        return try {
            JSONObject(String(plain)).also {
                check(it.getString("server") == stored.getString("server"))
                it.put("name", stored.getString("name"))
            }
        } finally { plain.fill(0) }
    }

    private fun ids() = prefs.all.keys.filter { it.startsWith("profile:") }.map { it.removePrefix("profile:") }
    private fun list(): JSONObject {
        val profiles = JSONArray()
        if (prefs.contains("connection")) profiles.put(json("id" to "legacy", "name" to "Upgrade saved connection", "mode" to "device"))
        for (profile in ids().map(::record) + temporary.values) {
            profiles.put(json("id" to profile.getString("id"), "mode" to profile.getString("mode"),
                "server" to profile.getString("server"), "name" to profile.getString("name")))
        }
        return json("profiles" to profiles)
    }

    suspend fun execute(args: JSONObject): JSONObject {
        val id = args.optString("id")
        return when (args.getString("action")) {
            "list" -> list()
            "pair" -> {
                val data = json("server" to args.getString("server"), "token" to args.getString("token"))
                val name = args.optString("name")
                try {
                    save(id, args.getString("mode"), name) { data }
                    if (id !in temporary) prefs.edit().putString("last", id).apply()
                    list()
                } catch (e: Exception) {
                    save(id, "session", name) { data }
                    list().put("warning", "${failure(e)} Session only. Retry in Settings.")
                }
            }
            "open" -> {
                val selected = id.ifEmpty {
                    val last = prefs.getString("last", null)
                    when {
                        prefs.contains("connection") -> "legacy"
                        last != null && last in ids() -> last
                        else -> ids().firstOrNull() ?: return JSONObject()
                    }
                }
                val data = open(selected)
                if (selected !in temporary) prefs.edit().putString("last", selected).apply()
                list().put("connection", data)
            }
            "change" -> {
                require(id in temporary || id in ids())
                val data = open(id)
                val mode = args.getString("mode")
                val name = args.getString("name").trim().take(64).ifEmpty { data.getString("server") }
                if (mode == data.getString("mode") && mode != "session") {
                    // A label change must not enroll a second passkey.
                    check(prefs.edit().putString("profile:$id", record(id).put("name", name).toString()).commit())
                } else {
                    save(id, mode, name) { data }
                    if (args.optBoolean("active") && mode != "session") prefs.edit().putString("last", id).apply()
                }
                list()
            }
            "remove" -> {
                val alias = if (prefs.contains("profile:$id")) record(id).optString("alias") else ""
                val edit = prefs.edit().remove("profile:$id")
                if (id == "legacy") edit.remove("connection")
                check(edit.commit())
                temporary.remove(id)
                erase(alias)
                if (id == "legacy") erase(LEGACY)
                list()
            }
            else -> error("Unknown operation")
        }
    }

    fun failure(e: Exception) = when (e) {
        is StorageError -> e.message ?: "Unlock cancelled."
        is androidx.credentials.exceptions.CreateCredentialException,
        is androidx.credentials.exceptions.GetCredentialException -> "Passkey cancelled or unavailable. Check provider and app association."
        else -> "Could not unlock or save. Check device security or security key."
    }
}
