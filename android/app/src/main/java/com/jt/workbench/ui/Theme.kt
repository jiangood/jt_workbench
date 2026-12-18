package com.jt.workbench.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

private val LightColors = lightColorScheme(
    primary = Color(0xFF2F6B4F),
    onPrimary = Color.White,
    primaryContainer = Color(0xFFD5E8DB),
    onPrimaryContainer = Color(0xFF102A1D),
    secondary = Color(0xFF5C6B5F),
    onSecondary = Color.White,
    background = Color(0xFFF7F5EF),
    onBackground = Color(0xFF1E2420),
    surface = Color(0xFFFFFDF8),
    onSurface = Color(0xFF1E2420),
    surfaceVariant = Color(0xFFEAE8DF),
    onSurfaceVariant = Color(0xFF4A514B),
    outline = Color(0xFF7B827C),
    error = Color(0xFFB3261E),
    onError = Color.White,
)

private val DarkColors = darkColorScheme(
    primary = Color(0xFF9BD2B1),
    onPrimary = Color(0xFF0D3A22),
    primaryContainer = Color(0xFF1F5238),
    onPrimaryContainer = Color(0xFFD5E8DB),
    background = Color(0xFF121512),
    onBackground = Color(0xFFE3E5E0),
    surface = Color(0xFF181C19),
    onSurface = Color(0xFFE3E5E0),
    surfaceVariant = Color(0xFF262B27),
    onSurfaceVariant = Color(0xFFC4C9C3),
    outline = Color(0xFF8E958F),
)

@Composable
fun JtTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = if (isSystemInDarkTheme()) DarkColors else LightColors,
        content = content,
    )
}
