package com.dsautocomplete.settings

import com.intellij.credentialStore.CredentialAttributes
import com.intellij.credentialStore.Credentials
import com.intellij.credentialStore.generateServiceName
import com.intellij.ide.passwordSafe.PasswordSafe
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.util.concurrency.AppExecutorUtil
import java.util.concurrent.CancellationException
import java.util.concurrent.ExecutorService

/**
 * Thread-safe credential helper backed by JetBrains [PasswordSafe], with fallback to
 * [DsSettingsState.apiKeyFallback] and the `DS_AUTOCOMPLETE_API_KEY` environment variable,
 * plus optional independent `nesApiKey` for Phase 4 Dual-Track Next-Edit routing.
 */
object DsCredentialStore {
    const val ENV_VAR_NAME = "DS_AUTOCOMPLETE_API_KEY"
    const val NES_ENV_VAR_NAME = "DS_AUTOCOMPLETE_NES_API_KEY"
    private const val SERVICE_SUBSYSTEM = "DsAutocomplete"
    private const val ACCOUNT_KEY = "apiKey"
    private const val NES_ACCOUNT_KEY = "nesApiKey"

    private val lock = Any()
    private val executorLock = Any()

    @Volatile
    private var writeExecutor: ExecutorService? = null

    internal var executorFactory: () -> ExecutorService = {
        AppExecutorUtil.createBoundedApplicationPoolExecutor("DsCredentialStore", 1)
    }

    @Volatile
    private var cacheLoaded: Boolean = false

    @Volatile
    private var cachedSafeKey: String? = null

    @Volatile
    private var cachedNesSafeKey: String? = null

    private val credentialAttributes: CredentialAttributes by lazy {
        CredentialAttributes(generateServiceName(SERVICE_SUBSYSTEM, ACCOUNT_KEY))
    }

    private val nesCredentialAttributes: CredentialAttributes by lazy {
        CredentialAttributes(generateServiceName(SERVICE_SUBSYSTEM, NES_ACCOUNT_KEY))
    }

    internal fun getOrCreateWriteExecutor(): ExecutorService {
        writeExecutor?.takeIf { !it.isShutdown }?.let { return it }
        synchronized(executorLock) {
            val current = writeExecutor
            if (current != null && !current.isShutdown) {
                return current
            }
            val created = executorFactory()
            writeExecutor = created
            return created
        }
    }

    internal fun hasActiveWriteExecutor(): Boolean =
        synchronized(executorLock) {
            val current = writeExecutor
            current != null && !current.isShutdown
        }

    /**
     * Shuts down and clears the lazy credential write executor so dynamic plugin unload or test
     * disposal leaves zero lingering worker threads and future writes lazily recreate a fresh pool.
     */
    fun shutdownForDispose() {
        val toShutdown = synchronized(executorLock) {
            val current = writeExecutor
            writeExecutor = null
            current
        } ?: return
        try {
            toShutdown.shutdownNow()
        } catch (e: ProcessCanceledException) {
            throw e
        } catch (e: CancellationException) {
            throw e
        } catch (_: Throwable) {
        }
    }

    fun warmUpAsync(onLoaded: (() -> Unit)? = null) {
        if (cacheLoaded || ApplicationManager.getApplication() == null) {
            onLoaded?.invoke()
            return
        }
        AppExecutorUtil.getAppExecutorService().execute {
            loadFromPasswordSafe()
            onLoaded?.invoke()
        }
    }

    fun isSafeLoaded(): Boolean = cacheLoaded

    fun getCachedSafeKey(): String? = cachedSafeKey

    fun getCachedNesSafeKey(): String? = cachedNesSafeKey

    fun resolveApiKey(fallbackSetting: String? = null): String {
        if (!cacheLoaded && ApplicationManager.getApplication() != null) {
            loadFromPasswordSafe()
        }
        return selectEffectiveKey(cachedSafeKey, fallbackSetting)
    }

    fun resolveApiKeySafe(fallbackSetting: String? = null): String {
        val app = ApplicationManager.getApplication()
        if (app != null && !cacheLoaded) {
            if (app.isDispatchThread) {
                warmUpAsync()
            } else {
                loadFromPasswordSafe()
            }
        }
        return selectEffectiveKey(cachedSafeKey, fallbackSetting)
    }

    fun resolveNesApiKey(nesFallbackSetting: String? = null, primaryFallbackSetting: String? = null): String {
        if (!cacheLoaded && ApplicationManager.getApplication() != null) {
            loadFromPasswordSafe()
        }
        return selectEffectiveNesKey(cachedNesSafeKey, nesFallbackSetting, primaryFallbackSetting)
    }

    fun resolveNesApiKeySafe(nesFallbackSetting: String? = null, primaryFallbackSetting: String? = null): String {
        val app = ApplicationManager.getApplication()
        if (app != null && !cacheLoaded) {
            if (app.isDispatchThread) {
                warmUpAsync()
            } else {
                loadFromPasswordSafe()
            }
        }
        return selectEffectiveNesKey(cachedNesSafeKey, nesFallbackSetting, primaryFallbackSetting)
    }

    fun saveApiKey(rawKey: String) {
        val trimmed = rawKey.trim()
        synchronized(lock) {
            cachedSafeKey = trimmed
            cacheLoaded = true
        }
        persistToSafe(credentialAttributes, ACCOUNT_KEY, trimmed)
    }

    fun saveNesApiKey(rawKey: String) {
        val trimmed = rawKey.trim()
        synchronized(lock) {
            cachedNesSafeKey = trimmed
            cacheLoaded = true
        }
        persistToSafe(nesCredentialAttributes, NES_ACCOUNT_KEY, trimmed)
    }

    private fun persistToSafe(attrs: CredentialAttributes, account: String, trimmed: String) {
        val app = ApplicationManager.getApplication() ?: return
        val executor = getOrCreateWriteExecutor()
        val writeTask = Runnable {
            try {
                val safe = PasswordSafe.instance
                if (trimmed.isEmpty()) {
                    safe.set(attrs, null)
                } else {
                    safe.set(attrs, Credentials(account, trimmed))
                }
            } catch (e: ProcessCanceledException) {
                throw e
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
            }
        }
        if (app.isDispatchThread) {
            try {
                executor.execute(writeTask)
            } catch (e: ProcessCanceledException) {
                throw e
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
            }
        } else {
            try {
                executor.submit(writeTask).get()
            } catch (e: ProcessCanceledException) {
                throw e
            } catch (e: CancellationException) {
                throw e
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            } catch (_: Throwable) {
            }
        }
    }

    private fun loadFromPasswordSafe() {
        synchronized(lock) {
            if (cacheLoaded) return
            val loadedPrimary = try {
                PasswordSafe.instance.getPassword(credentialAttributes)?.trim().orEmpty()
            } catch (e: ProcessCanceledException) {
                throw e
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
                ""
            }
            val loadedNes = try {
                PasswordSafe.instance.getPassword(nesCredentialAttributes)?.trim().orEmpty()
            } catch (_: Throwable) {
                ""
            }
            cachedSafeKey = loadedPrimary
            cachedNesSafeKey = loadedNes
            cacheLoaded = true
        }
    }

    private fun selectEffectiveKey(safeKey: String?, fallbackSetting: String?): String {
        val fromSafe = safeKey?.trim().orEmpty()
        if (fromSafe.isNotEmpty()) return fromSafe

        val fallback = (fallbackSetting
            ?: DsSettingsService.getInstanceOrNull()?.state?.apiKeyFallback)
            ?.trim()
            .orEmpty()
        if (fallback.isNotEmpty()) return fallback

        return System.getenv(ENV_VAR_NAME)?.trim().orEmpty()
    }

    private fun selectEffectiveNesKey(
        nesSafeKey: String?,
        nesFallbackSetting: String?,
        primaryFallbackSetting: String?,
    ): String {
        val fromNesSafe = nesSafeKey?.trim().orEmpty()
        if (fromNesSafe.isNotEmpty()) return fromNesSafe

        val nesFallback = (nesFallbackSetting
            ?: DsSettingsService.getInstanceOrNull()?.state?.nesApiKeyFallback)
            ?.trim()
            .orEmpty()
        if (nesFallback.isNotEmpty()) return nesFallback

        val fromNesEnv = System.getenv(NES_ENV_VAR_NAME)?.trim().orEmpty()
        if (fromNesEnv.isNotEmpty()) return fromNesEnv

        return selectEffectiveKey(cachedSafeKey, primaryFallbackSetting)
    }
}
