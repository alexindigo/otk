// SPDX-License-Identifier: LGPL-3.0-only
export type {
  PluginModuleLoader,
  PluginPanelContext,
  PluginPanelModule,
  PluginPanelProject,
  PluginPanelSession,
  PluginPanelTask,
} from "./features/plugin-panels.tsx";
export { default as ProgressStatus } from "./components/ProgressStatus.tsx";
export { default as ControlValue } from "./components/ControlValue.tsx";
export { TreeItem, TreeNode } from "./components/Tree.tsx";
export { default as Select } from "./components/Select.tsx";
export { default as OverflowRow } from "./components/OverflowRow.tsx";
export { default as AuthColumn } from "./components/AuthColumn.tsx";
export { default as OperationFeedback } from "./components/OperationFeedback.tsx";
export { default as FieldFeedback } from "./components/FieldFeedback.tsx";
export { default as PaneState } from "./components/PaneState.tsx";
export { default as FeedbackStatus } from "./components/FeedbackStatus.tsx";
export { default as ActionSlot } from "./components/ActionSlot.tsx";
export { default as ContentSlot } from "./components/ContentSlot.tsx";
export {
  default as ScrollRegion,
  type ScrollAxis,
  type ScrollbarPaint,
  scrollRegion,
} from "./components/ScrollRegion.tsx";
export { feedbackState } from "./components/feedback-state.ts";
export { bindFeedback } from "./state/feedback.ts";
export {
  createHighlightLease,
  highlightBlock,
  type HighlightLease,
} from "./highlight/client.ts";
export type { HighlightToken } from "./highlight/types.ts";
export { copyText } from "./clipboard.ts";
export { HighlightProvider } from "./highlight/context.tsx";
/** Reusable Solid 2 UI, client bindings and consumer-owned feature registries. */
export { default as Blocks } from "./components/Blocks.tsx";
export { default as Code } from "./components/Code.tsx";
export { default as Diff } from "./components/Diff.tsx";
export { default as Message } from "./components/Message.tsx";
export { default as EntityPill } from "./components/EntityPill.tsx";
export { default as ActionButton } from "./components/ActionButton.tsx";
export { default as ToolLine } from "./components/ToolLine.tsx";
export { default as ToolFrame } from "./components/tools/ToolFrame.tsx";
export { default as ToolOutput } from "./components/tools/ToolOutput.tsx";
export { default as ToolPath } from "./components/tools/ToolPath.tsx";
export { relativeTarget } from "./components/tools/paths.ts";
export { PathProvider } from "./components/PathProvider.tsx";
export { countLabel } from "./components/tools/count.ts";
export {
  default as GenericTool,
  registerGenericTool,
} from "./components/tools/GenericTool.tsx";
export { default as Prompt } from "./components/Prompt.tsx";
export { default as SessionView } from "./components/SessionView.tsx";
export {
  bindSessionPresentation,
  type SessionPresentation,
} from "./state/session-presentation.ts";
export { default as Shell } from "./shell/Shell.tsx";
export { SessionList as ProjectSessions } from "./features/sessions.tsx";
export {
  default as VirtualList,
  LIST_OVERSCAN,
  type VirtualListControl,
} from "./components/VirtualList.tsx";
export { default as DeletedSession } from "./components/DeletedSession.tsx";
export { default as ListRow } from "./components/ListRow.tsx";
export { default as RightPanel } from "./components/RightPanel.tsx";
export { registerSessionsPanel } from "./features/sessions.tsx";
export { registerTimelinePanel } from "./features/timeline.tsx";
export { registerWorkPanel } from "./features/work-panel.tsx";
export { registerImagesPanel } from "./features/images.tsx";
export { default as Timeline } from "./components/Timeline.tsx";
export { registerActivityPanel } from "./features/approvals.tsx";
export {
  registerTerminalDialog,
  registerTerminalDock,
} from "./features/terminal/Terminal.tsx";
export { registerTerminalPrompt } from "./features/prompt/terminal.tsx";
export { registerAutoApprovePrompt } from "./features/prompt/register-approvals.ts";
export { default as ProjectTabs } from "./components/ProjectTabs.tsx";
export {
  default as ProjectChip,
  ProjectAvatar,
} from "./components/ProjectChip.tsx";
export { registerTaskDialogs, type TaskNameInput } from "./features/tasks.tsx";
export { registerCommandDialogs } from "./features/dialogs.tsx";
export { registerKnowledgeSearchDialog } from "./features/knowledge-search.tsx";
export {
  ProjectSettings,
  registerProjectDialogs,
} from "./features/projects.tsx";
export {
  default as ProjectInbox,
  type ProjectRow,
} from "./components/ProjectInbox.tsx";
export * from "./shell/context.tsx";
export { default as Sidebar } from "./components/Sidebar.tsx";
export { default as StatusLight } from "./components/StatusLight.tsx";
export { default as ConnectionLight } from "./components/ConnectionLight.tsx";
export { default as ActivityIndicator } from "./components/ActivityIndicator.tsx";
export {
  CONNECTION_STATES,
  type ConnectionInput,
  connectionLabel,
  type ConnectionLightState,
  connectionState,
} from "./components/connection-light.ts";
export {
  LIGHT_STATES,
  type LightState,
  sessionLight,
  showRunningRing,
} from "./components/status-light.ts";
export { default as Settings } from "./components/Settings.tsx";
export { default as VisualSettings } from "./components/VisualSettings.tsx";
export { default as TranscriptSettings } from "./components/TranscriptSettings.tsx";
export { paintVisualPreferences } from "./features/visual.ts";
export { default as Login } from "./components/Login.tsx";
export { default as Setup } from "./components/Setup.tsx";
export {
  Credentials,
  default as Form,
  FormInput,
  FormSelect,
  FormTextarea,
} from "./components/Form.tsx";
export {
  ComposerNoticeRow,
  default as ComposerNotice,
} from "./components/ComposerNotice.tsx";
export {
  default as RevertGroup,
  RevertConfirmation,
} from "./components/RevertGroup.tsx";
export {
  default as PermissionDock,
  registerPermissionDock,
} from "./components/PermissionDock.tsx";
export {
  default as QuestionDock,
  registerQuestionDock,
} from "./components/QuestionDock.tsx";
export {
  registerPermissionTakeover,
  registerQuestionTakeover,
} from "./features/request-docks.tsx";
export { default as DisplayMenu } from "./components/DisplayMenu.tsx";
export { createToggles, type Toggles } from "./components/Toggles.ts";
export { default as Docks } from "./components/Docks.tsx";
export { createIndex } from "./state/index.ts";
export { createSession } from "./state/session.ts";
export { createSidecars } from "./state/sidecars.ts";
export { solidState } from "./state/binding.ts";
export { selection, toggle } from "./components/selection.ts";
export { contextTarget } from "./components/context-target.ts";
export { default as ContextMenu } from "./components/ContextMenu.tsx";
export { DisclosuresProvider } from "./components/Disclosure.tsx";
export {
  type ContentIdentity,
  ContentIdentityProvider,
  type ContentTarget,
  TranscriptContext,
} from "./features/transcript-context.tsx";
export { default as SelectionContent } from "./components/SelectionContent.tsx";
export * from "./registries/renderers.ts";
export * from "./registries/prompt.ts";
export * from "./registries/context.tsx";
export * from "./registries/session.tsx";
export * from "./registries/composer.tsx";
export { default as RequestAge } from "./components/RequestAge.tsx";
export { default as TimeText } from "./components/TimeText.tsx";
export * from "./registries/shell.ts";
export { default as DialogHost } from "./components/DialogHost.tsx";
export { default as ComposerTakeovers } from "./components/ComposerTakeovers.tsx";
export * from "./components/prompt/model.ts";
export type {
  CompletionOption,
  MentionSources,
} from "./components/prompt/autocomplete.ts";
export { registerBashTool } from "./components/tools/BashTool.tsx";
export { registerReadTool } from "./components/tools/ReadTool.tsx";
export { registerSearchTool } from "./components/tools/SearchTool.tsx";
export { registerFetchTool } from "./components/tools/FetchTool.tsx";
export { registerWebSearchTool } from "./components/tools/WebSearchTool.tsx";
export { registerSkillTool } from "./components/tools/SkillTool.tsx";
export { registerEditTool } from "./components/tools/EditTool.tsx";
export { registerWriteTool } from "./components/tools/WriteTool.tsx";
export { registerPatchTool } from "./components/tools/PatchTool.tsx";
export { registerTaskTool } from "./components/tools/TaskTool.tsx";
export { registerTodoTool } from "./components/Todo.tsx";
export { registerQuestionTool } from "./components/tools/QuestionTool.tsx";
export { registerTextPart } from "./components/parts/TextPart.tsx";
export { registerReasoningPart } from "./components/parts/ReasoningPart.tsx";
export { registerToolPart } from "./components/parts/ToolPart.tsx";
export {
  registerFilePart,
  registerImageDialog,
} from "./components/parts/FilePart.tsx";
export { registerAgentPart } from "./components/parts/AgentPart.tsx";
export { registerCompactionPart } from "./components/parts/CompactionPart.tsx";
export { registerUnknownPart } from "./components/parts/UnknownPart.tsx";
export { registerMetadataParts } from "./components/parts/MetadataPart.ts";
export { registerShellPrompt } from "./features/prompt/shell.ts";
export { registerMentionsPrompt } from "./features/prompt/mentions.ts";
export { registerSlashPrompt } from "./features/prompt/slash.ts";
export { registerSkillsPrompt } from "./features/prompt/skills.tsx";
export { registerHistoryPrompt } from "./features/prompt/history.ts";
export { registerPastePrompt } from "./features/prompt/paste.ts";
export { registerAttachmentsPrompt } from "./features/prompt/attachments.tsx";
export {
  registerEditorDialog,
  registerEditorPrompt,
} from "./features/prompt/editor.tsx";
export { registerComposerPickers } from "./features/prompt/agents.tsx";
export { default as ListPicker } from "./components/ListPicker.tsx";
export type {
  ListPickerControl,
  PickerGroup,
  PickerItem,
} from "./components/ListPicker.tsx";
export * from "./keyboard/keys.ts";
export * from "./keyboard/dispatcher.ts";
export * from "./keyboard/context.tsx";
export { default as Palette } from "./components/Palette.tsx";
export { default as KeysHelp } from "./components/KeysHelp.tsx";
export { default as ThemePicker } from "./components/ThemePicker.tsx";
export * from "./theme/slots.ts";
export * from "./theme/registry.ts";
export * from "./theme/engine.ts";
export { registerOtkThemes } from "./features/theme/otk.ts";
export {
  registerToastChannel,
  type ToastItem,
  type ToastsModel,
} from "./features/notify/toast.ts";
export {
  type BrowserNotificationStatus,
  registerOsChannel,
} from "./features/notify/os.ts";
export { registerSoundChannel } from "./features/notify/sound.ts";
export { attentionBadge } from "./features/notify/badge.ts";
export { default as Toasts } from "./components/Toasts.tsx";
export {
  default as NotificationSettings,
  type NotificationPreference,
} from "./components/NotificationSettings.tsx";
export { registerCompactPrompt } from "./features/prompt/compact.ts";
export { default as FormDock } from "./components/FormDock.tsx";
export {
  registerFormTakeover,
  registerGlobalForms,
} from "./features/forms.tsx";
export { registerFilePreviewDialog } from "./components/FilePreview.tsx";
export {
  registerSkillPreviewDialog,
  type SkillPreviewInput,
  SkillPreviewView,
} from "./components/SkillPreview.tsx";
export { registerAdapterDialogs } from "./features/adapter-settings.tsx";
export { registerProviderDialogs } from "./features/provider-settings.tsx";
