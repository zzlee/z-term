package dev.zterm.android

import org.json.JSONObject

/** Subset of z-term SessionInfo used by the spike app. */
data class SessionInfo(
    val id: String,
    val index: Int,
    val name: String,
    val oscTitle: String?,
    val customName: Boolean,
    val managed: Boolean,
    val alive: Boolean,
    val exitCode: Int?,
    val cols: Int,
    val rows: Int,
    val processTitle: String,
) {
    /** Display name priority: customName's name > oscTitle > name. */
    val displayTitle: String
        get() = if (customName && name.isNotBlank()) {
            name
        } else {
            oscTitle?.takeIf { it.isNotBlank() } ?: name
        }

    companion object {
        fun fromJson(o: JSONObject): SessionInfo = SessionInfo(
            id = o.getString("id"),
            index = o.optInt("index", -1),
            name = o.optString("name", ""),
            oscTitle = o.optString("oscTitle").ifEmpty { null },
            customName = o.optBoolean("customName", false),
            managed = o.optBoolean("managed", false),
            alive = o.optBoolean("alive", false),
            exitCode = if (o.isNull("exitCode")) null else o.optInt("exitCode"),
            cols = o.optInt("cols", 80),
            rows = o.optInt("rows", 24),
            processTitle = o.optString("processTitle", ""),
        )
    }
}
