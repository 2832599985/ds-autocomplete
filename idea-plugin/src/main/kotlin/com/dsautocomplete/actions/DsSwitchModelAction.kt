package com.dsautocomplete.actions

import com.dsautocomplete.ui.DsControlCenter
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys

/**
 * Ctrl+Alt+Shift+M action opening the DS Autocomplete Control Center popup (enable/pause, thinking tier,
 * model switcher, /v1/models discovery, API key setup, telemetry stats, and settings).
 */
class DsSwitchModelAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        e.presentation.isEnabled = true
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project
        val editor = e.getData(CommonDataKeys.EDITOR)
        DsControlCenter.showPopup(project = project, dataContext = e.dataContext, editor = editor)
    }
}

/**
 * Tools menu / action to toggle inline completion enabled/paused state.
 */
class DsToggleEnabledAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        e.presentation.isEnabled = true
    }

    override fun actionPerformed(e: AnActionEvent) {
        DsControlCenter.toggleEnabled(e.project)
    }
}

/**
 * Tools menu action opening the DS Autocomplete settings configurable.
 */
class DsOpenSettingsAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        e.presentation.isEnabled = true
    }

    override fun actionPerformed(e: AnActionEvent) {
        DsControlCenter.openSettings(e.project)
    }
}
