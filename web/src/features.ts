// SPDX-License-Identifier: LGPL-3.0-only
import {
  browserThemeEnvironment,
  createUiRegistries,
  registerActivityPanel,
  registerAdapterDialogs,
  registerAgentPart,
  registerAttachmentsPrompt,
  registerAutoApprovePrompt,
  registerBashTool,
  registerCommandDialogs,
  registerCompactionPart,
  registerCompactPrompt,
  registerComposerPickers,
  registerEditorDialog,
  registerEditorPrompt,
  registerEditTool,
  registerFetchTool,
  registerFilePart,
  registerFilePreviewDialog,
  registerFormTakeover,
  registerGenericTool,
  registerGlobalForms,
  registerHistoryPrompt,
  registerImageDialog,
  registerImagesPanel,
  registerKnowledgeSearchDialog,
  registerMentionsPrompt,
  registerMetadataParts,
  registerOtkThemes,
  registerPastePrompt,
  registerPatchTool,
  registerPermissionTakeover,
  registerProjectDialogs,
  registerProviderDialogs,
  registerQuestionTakeover,
  registerQuestionTool,
  registerReadTool,
  registerReasoningPart,
  registerSearchTool,
  registerSessionsPanel,
  registerShellPrompt,
  registerSkillPreviewDialog,
  registerSkillsPrompt,
  registerSkillTool,
  registerSlashPrompt,
  registerTaskDialogs,
  registerTaskTool,
  registerTerminalDialog,
  registerTerminalDock,
  registerTerminalPrompt,
  registerTextPart,
  registerTimelinePanel,
  registerTodoTool,
  registerToolPart,
  registerUnknownPart,
  registerWebSearchTool,
  registerWorkPanel,
  registerWriteTool,
  ThemeEngine,
  ThemeRegistry,
  type UiRegistries,
} from "@otk/ui";

/** The application selects modules; each module owns its registration. */
export function applicationUi(): UiRegistries {
  const ui = createUiRegistries();
  registerGenericTool(ui.tools);
  registerBashTool(ui.tools);
  registerReadTool(ui.tools);
  registerSearchTool(ui.tools);
  registerFetchTool(ui.tools);
  registerWebSearchTool(ui.tools);
  registerSkillTool(ui.tools);
  registerEditTool(ui.tools);
  registerWriteTool(ui.tools);
  registerPatchTool(ui.tools);
  registerTaskTool(ui.tools);
  registerTodoTool(ui.tools);
  registerQuestionTool(ui.tools);
  registerTextPart(ui.parts);
  registerReasoningPart(ui.parts);
  registerToolPart(ui.parts, ui.tools);
  registerFilePart(ui.parts);
  registerImageDialog(ui.dialogs);
  registerFilePreviewDialog(ui.dialogs);
  registerSkillPreviewDialog(ui.dialogs);
  registerAgentPart(ui.parts);
  registerCompactionPart(ui.parts);
  registerUnknownPart(ui.parts);
  registerMetadataParts(ui.parts);
  registerShellPrompt(ui.prompt);
  registerMentionsPrompt(ui.prompt);
  registerSlashPrompt(ui.prompt);
  registerSkillsPrompt(ui.prompt);
  registerHistoryPrompt(ui.prompt);
  registerPastePrompt(ui.prompt);
  registerAttachmentsPrompt(ui.prompt);
  registerTerminalPrompt(ui.prompt);
  registerEditorPrompt(ui.prompt);
  registerEditorDialog(ui.dialogs);
  registerAutoApprovePrompt(ui.prompt);
  registerComposerPickers(ui.prompt);
  registerCompactPrompt(ui.prompt);
  registerPermissionTakeover(ui.takeovers);
  registerQuestionTakeover(ui.takeovers);
  registerFormTakeover(ui.takeovers);
  registerGlobalForms(ui.global);
  registerCommandDialogs(ui.dialogs);
  registerKnowledgeSearchDialog(ui.dialogs);
  registerProjectDialogs(ui.dialogs);
  registerAdapterDialogs(ui.dialogs);
  registerProviderDialogs(ui.dialogs);
  registerTaskDialogs(ui.dialogs);
  registerSessionsPanel(ui.panels);
  registerTimelinePanel(ui.panels);
  registerActivityPanel(ui.panels);
  registerWorkPanel(ui.panels);
  registerImagesPanel(ui.panels);
  registerTerminalDock(ui.composerDocks);
  registerTerminalDialog(ui.dialogs);
  return ui;
}

/** Themes, like renderers, are explicitly selected at application composition. */
export function applicationTheme(committed: string): ThemeEngine {
  const themes = new ThemeRegistry();
  registerOtkThemes(themes);
  return new ThemeEngine(themes, browserThemeEnvironment(), committed);
}
