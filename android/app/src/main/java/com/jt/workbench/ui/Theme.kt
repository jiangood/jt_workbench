package com.jt.workbench.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp

private val LightColors = lightColorScheme(
    primary = Color(0xFF2F6B4F),
    onPrimary = Color.White,
    primaryContainer = Color(0xFFD5E8DB),
    onPrimaryContainer = Color(0xFF102A1D),
    secondary = Color(0xFF5C6B5F),
    onSecondary = Color.White,
    secondaryContainer = Color(0xFFE3EFE7),
    onSecondaryContainer = Color(0xFF1B3326),
    tertiary = Color(0xFF8A6414),
    onTertiary = Color.White,
    tertiaryContainer = Color(0xFFFBEFD5),
    onTertiaryContainer = Color(0xFF4A3300),
    background = Color(0xFFF7F5EF),
    onBackground = Color(0xFF1E2420),
    surface = Color(0xFFFFFDF8),
    onSurface = Color(0xFF1E2420),
    surfaceVariant = Color(0xFFEAE8DF),
    onSurfaceVariant = Color(0xFF4A514B),
    outline = Color(0xFF7B827C),
    outlineVariant = Color(0xFFD8D5CB),
    error = Color(0xFFB3261E),
    onError = Color.White,
    errorContainer = Color(0xFFF7E4E2),
    onErrorContainer = Color(0xFF5A1510),
    scrim = Color(0xFF000000),
)

private val DarkColors = darkColorScheme(
    primary = Color(0xFF9BD2B1),
    onPrimary = Color(0xFF0D3A22),
    primaryContainer = Color(0xFF1F5238),
    onPrimaryContainer = Color(0xFFD5E8DB),
    secondary = Color(0xFFB6C7B9),
    onSecondary = Color(0xFF22331F),
    secondaryContainer = Color(0xFF2A4336),
    onSecondaryContainer = Color(0xFFD5E8DB),
    tertiary = Color(0xFFE7C77F),
    onTertiary = Color(0xFF3F2E00),
    tertiaryContainer = Color(0xFF594400),
    onTertiaryContainer = Color(0xFFFBEFD5),
    background = Color(0xFF121512),
    onBackground = Color(0xFFE3E5E0),
    surface = Color(0xFF181C19),
    onSurface = Color(0xFFE3E5E0),
    surfaceVariant = Color(0xFF262B27),
    onSurfaceVariant = Color(0xFFC4C9C3),
    outline = Color(0xFF8E958F),
    outlineVariant = Color(0xFF40463F),
    error = Color(0xFFF2B8B5),
    onError = Color(0xFF601410),
    errorContainer = Color(0xFF8C1D18),
    onErrorContainer = Color(0xFFF9DEDC),
    scrim = Color(0xFF000000),
)

private val JtShapes = Shapes(
    extraSmall = RoundedCornerShape(6.dp),
    small = RoundedCornerShape(10.dp),
    medium = RoundedCornerShape(14.dp),
    large = RoundedCornerShape(20.dp),
    extraLarge = RoundedCornerShape(28.dp),
)

@Composable
fun JtTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = if (isSystemInDarkTheme()) DarkColors else LightColors,
        shapes = JtShapes,
        content = content,
    )
}
