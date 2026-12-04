package com.example.gallery

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Collections
import androidx.compose.material.icons.outlined.DriveFolderUpload
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.Swipe
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
fun GalleryBottomBar(selected: GalleryTab, onSelect: (GalleryTab) -> Unit) {
    Column(Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surface)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .selectableGroup()
                .windowInsetsPadding(WindowInsets.navigationBars)
                .padding(horizontal = 8.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            TabItem(GalleryTab.Pictures, selected, onSelect, Icons.Outlined.Image, stringResource(R.string.tab_pictures))
            TabItem(GalleryTab.Drive, selected, onSelect, Icons.Outlined.DriveFolderUpload, stringResource(R.string.tab_drive))
            TabItem(GalleryTab.Albums, selected, onSelect, Icons.Outlined.Collections, stringResource(R.string.tab_albums))
            TabItem(GalleryTab.Swipe, selected, onSelect, Icons.Outlined.Swipe, stringResource(R.string.tab_swipe))
            TabItem(GalleryTab.Menu, selected, onSelect, Icons.Outlined.Tune, stringResource(R.string.settings))
        }
    }
}

@Composable
private fun RowScope.TabItem(
    tab: GalleryTab,
    selected: GalleryTab,
    onSelect: (GalleryTab) -> Unit,
    icon: ImageVector,
    label: String,
) {
    val active = tab == selected
    val content = if (active) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant
    Column(
        modifier = Modifier
            .weight(1f)
            .clip(MaterialTheme.shapes.medium)
            .selectable(selected = active, role = Role.Tab) { onSelect(tab) }
            .heightIn(min = 56.dp)
            .padding(top = 8.dp, bottom = 7.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        // The visible label already names the tab; a description on the icon would
        // make TalkBack read it twice.
        Icon(icon, contentDescription = null, tint = content, modifier = Modifier.size(24.dp))
        Spacer(Modifier.height(4.dp))
        Text(
            text = label,
            color = content,
            fontSize = 12.sp,
            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
            maxLines = 1,
        )
    }
}

@GalleryPreview
@Composable
private fun GalleryBottomBarPreview() = GalleryPreviewSurface {
    GalleryBottomBar(GalleryTab.Pictures, onSelect = {})
}
