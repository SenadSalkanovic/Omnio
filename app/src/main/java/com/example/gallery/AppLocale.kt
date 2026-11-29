package com.example.gallery

import android.content.Context
import android.content.res.Configuration
import java.util.Locale

/**
 * In-app language override. "" means follow the system locale.
 * To add a language: add the tag+label in [SettingsScreen]'s language row
 * and a matching res/values-<tag>/strings.xml.
 */
// ponytail: repository/server error strings stay English; translate via error codes if that ever matters
object AppLocale {
    private const val PREFS = "app_locale"
    private const val KEY = "language"

    fun get(context: Context): String = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, "") ?: ""

    fun set(context: Context, tag: String) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY, tag).apply()
    }

    /** Returns a context whose resources resolve in the chosen language. */
    fun wrap(context: Context): Context {
        val tag = get(context)
        if (tag.isBlank()) return context
        val locale = Locale.forLanguageTag(tag)
        Locale.setDefault(locale)
        val config = Configuration(context.resources.configuration)
        config.setLocale(locale)
        return context.createConfigurationContext(config)
    }
}
