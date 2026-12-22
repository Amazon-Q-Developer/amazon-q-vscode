/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    isValidAuthFollowUpType,
    INSERT_TO_CURSOR_POSITION,
    AUTH_FOLLOW_UP_CLICKED,
    CHAT_OPTIONS,
    COPY_TO_CLIPBOARD,
    AuthFollowUpType,
    DISCLAIMER_ACKNOWLEDGED,
    UiMessageResultParams,
    CHAT_PROMPT_OPTION_ACKNOWLEDGED,
    ChatPromptOptionAcknowledgedMessage,
    STOP_CHAT_RESPONSE,
    StopChatResponseMessage,
    OPEN_FILE_DIALOG,
} from '@aws/chat-client-ui-types'
import {
    ChatResult,
    chatRequestType,
    ChatParams,
    followUpClickNotificationType,
    quickActionRequestType,
    QuickActionResult,
    QuickActionParams,
    insertToCursorPositionNotificationType,
    ErrorCodes,
    ResponseError,
    openTabRequestType,
    getSerializedChatRequestType,
    listConversationsRequestType,
    conversationClickRequestType,
    listMcpServersRequestType,
    mcpServerClickRequestType,
    ShowSaveFileDialogRequestType,
    ShowSaveFileDialogParams,
    LSPErrorCodes,
    tabBarActionRequestType,
    ShowDocumentParams,
    ShowDocumentResult,
    ShowDocumentRequest,
    contextCommandsNotificationType,
    ContextCommandParams,
    openFileDiffNotificationType,
    OpenFileDiffParams,
    LINK_CLICK_NOTIFICATION_METHOD,
    LinkClickParams,
    INFO_LINK_CLICK_NOTIFICATION_METHOD,
    READY_NOTIFICATION_METHOD,
    buttonClickRequestType,
    ButtonClickResult,
    CancellationTokenSource,
    chatUpdateNotificationType,
    ChatUpdateParams,
    chatOptionsUpdateType,
    ChatOptionsUpdateParams,
    listRulesRequestType,
    ruleClickRequestType,
    pinnedContextNotificationType,
    activeEditorChangedNotificationType,
    listAvailableModelsRequestType,
    ShowOpenDialogRequestType,
    ShowOpenDialogParams,
    openFileDialogRequestType,
    OpenFileDialogResult,
} from '@aws/language-server-runtimes/protocol'
import { v4 as uuidv4 } from 'uuid'
import * as vscode from 'vscode'
import * as path from 'path'
import { Disposable, BaseLanguageClient, Position, TextDocumentIdentifier } from 'vscode-languageclient'
import { AmazonQChatViewProvider } from './webviewProvider'
import {
    AggregatedCodeScanIssue,
    AuthUtil,
    CodeAnalysisScope,
    CodeScanIssue,
    CodeWhispererSettings,
    initSecurityScanRender,
    ReferenceLogViewProvider,
    SecurityIssueTreeViewProvider,
    CodeWhispererConstants,
    severities,
} from 'aws-core-vscode/codewhisperer'
import {
    AmazonQPromptSettings,
    messages,
    openWebLink,
    parseWebLink,
    isTextEditor,
    globals,
    resolveWorkspaceFilePath,
    setContext,
} from 'aws-core-vscode/shared'
import { DefaultAmazonQAppInitContext, messageDispatcher, referenceLogText } from 'aws-core-vscode/amazonq'
import { telemetry } from 'aws-core-vscode/telemetry'
import { isValidResponseError } from './error'
import { decryptResponse, encryptRequest } from '../encryption'
import { getCursorState } from '../utils'
import { focusAmazonQPanel } from './commands'
import { ChatMessage } from '@aws/language-server-runtimes/server-interface'
import { CommentUtils } from 'aws-core-vscode/utils'

export function registerActiveEditorChangeListener(languageClient: BaseLanguageClient) {
    let debounceTimer: NodeJS.Timeout | undefined
    vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (debounceTimer) {
            clearTimeout(debounceTimer)
        }
        debounceTimer = setTimeout(() => {
            let textDocument = undefined
            let cursorState = undefined
            if (editor) {
                textDocument = {
                    uri: editor.document.uri.toString(),
                }
                cursorState = getCursorState(editor.selections)
            }
            void languageClient.sendNotification(activeEditorChangedNotificationType.method, {
                textDocument,
                cursorState,
            })
        }, 100)
    })
}

export function registerLanguageServerEventListener(
    languageClient: BaseLanguageClient,
    provider: AmazonQChatViewProvider
) {
    languageClient.info(
        'Language client received initializeResult from server:',
        JSON.stringify(languageClient.initializeResult)
    )

    const chatOptions = languageClient.initializeResult?.awsServerCapabilities?.chatOptions

    // overide the quick action commands provided by flare server initialization, which doesn't provide the group header
    if (chatOptions?.quickActions?.quickActionsCommandGroups?.[0]) {
        chatOptions.quickActions.quickActionsCommandGroups[0].groupName = 'Quick Actions'
    }

    // This passes through metric data from LSP events to Toolkit telemetry with all fields from the LSP server
    languageClient.onTelemetry((e: any) => {
        const telemetryName: string = e.name
        languageClient.info(`[VSCode Telemetry] Emitting ${telemetryName} telemetry: ${JSON.stringify(e.data)}`)
        try {
            // Flare is now the source of truth for metrics instead of depending on each IDE client and toolkit-common
            const metric = (telemetry as any).getMetric(telemetryName)
            metric?.emit(e.data)
        } catch (error) {
            languageClient.warn(`[VSCode Telemetry] Failed to emit ${telemetryName}: ${error}`)
        }
    })
}

export function registerMessageListeners(
    languageClient: BaseLanguageClient,
    provider: AmazonQChatViewProvider,
    encryptionKey: Buffer,
    openExternal: typeof vscode.env.openExternal = vscode.env.openExternal
) {
    const chatStreamTokens = new Map<string, CancellationTokenSource>() // tab id -> token

    // Keep track of pending chat options to send when webview UI is ready
    const pendingChatOptions = languageClient.initializeResult?.awsServerCapabilities?.chatOptions

    provider.webview?.onDidReceiveMessage(async (message) => {
        languageClient.info(`[VSCode Client]  Received ${JSON.stringify(describeChatMessageForLog(message))} from chat`)

        if ((message.tabType && message.tabType !== 'cwc') || messageDispatcher.isLegacyEvent(message.command)) {
            // handle the mynah ui -> agent legacy flow
            messageDispatcher.handleWebviewEvent(
                message,
                DefaultAmazonQAppInitContext.instance.getWebViewToAppsMessagePublishers()
            )
            return
        }

        const webview = provider.webview

        switch (message.command) {
            // Handle "aws/chat/ready" event
            case READY_NOTIFICATION_METHOD:
                languageClient.info(`[VSCode Client] "aws/chat/ready" event is received, sending chat options`)
                if (webview && pendingChatOptions) {
                    try {
                        await webview.postMessage({
                            command: CHAT_OPTIONS,
                            params: pendingChatOptions,
                        })

                        // Display a more readable representation of quick actions
                        const quickActionCommands =
                            pendingChatOptions?.quickActions?.quickActionsCommandGroups?.[0]?.commands || []
                        const quickActionsDisplay = quickActionCommands.map((cmd: any) => cmd.command).join(', ')
                        languageClient.info(
                            `[VSCode Client] Chat options flags: mcpServers=${pendingChatOptions?.mcpServers}, history=${pendingChatOptions?.history}, export=${pendingChatOptions?.export}, quickActions=[${quickActionsDisplay}]`
                        )
                        void languageClient.sendNotification(message.command, message.params)
                    } catch (err) {
                        languageClient.error(
                            `[VSCode Client] Failed to send CHAT_OPTIONS after "aws/chat/ready" event: ${(err as Error).message}`
                        )
                    }
                }
                break
            case COPY_TO_CLIPBOARD:
                languageClient.info('[VSCode Client] Copy to clipboard event received')
                try {
                    await messages.copyToClipboard(message.params.code)
                } catch (e: unknown) {
                    languageClient.error(`[VSCode Client] Failed to copy to clipboard: ${(e as Error).message}`)
                }
                break
            case INSERT_TO_CURSOR_POSITION: {
                const editor = vscode.window.activeTextEditor
                let textDocument: TextDocumentIdentifier | undefined = undefined
                let cursorPosition: Position | undefined = undefined
                if (editor) {
                    cursorPosition = editor.selection.active
                    textDocument = { uri: editor.document.uri.toString() }
                }

                void languageClient.sendNotification(insertToCursorPositionNotificationType.method, {
                    ...message.params,
                    cursorPosition,
                    textDocument,
                })
                break
            }
            case AUTH_FOLLOW_UP_CLICKED: {
                languageClient.info('[VSCode Client] AuthFollowUp clicked')
                const authType = message.params.authFollowupType
                const reAuthTypes: AuthFollowUpType[] = ['re-auth', 'missing_scopes']
                const fullAuthTypes: AuthFollowUpType[] = ['full-auth', 'use-supported-auth']

                if (reAuthTypes.includes(authType)) {
                    try {
                        await AuthUtil.instance.reauthenticate()
                    } catch (e) {
                        languageClient.error(
                            `[VSCode Client] Failed to re-authenticate after AUTH_FOLLOW_UP_CLICKED: ${(e as Error).message}`
                        )
                    }
                }

                if (fullAuthTypes.includes(authType)) {
                    try {
                        await AuthUtil.instance.secondaryAuth.deleteConnection()
                    } catch (e) {
                        languageClient.error(
                            `[VSCode Client] Failed to authenticate after AUTH_FOLLOW_UP_CLICKED: ${(e as Error).message}`
                        )
                    }
                }
                break
            }
            case DISCLAIMER_ACKNOWLEDGED: {
                void AmazonQPromptSettings.instance.update('amazonQChatDisclaimer', true)
                break
            }
            case CHAT_PROMPT_OPTION_ACKNOWLEDGED: {
                const acknowledgedMessage = message as ChatPromptOptionAcknowledgedMessage
                switch (acknowledgedMessage.params.messageId) {
                    case 'programmerModeCardId': {
                        void AmazonQPromptSettings.instance.disablePrompt('amazonQChatPairProgramming')
                        break
                    }
                    case 'client-deprecation-notice': {
                        void AmazonQPromptSettings.instance.disablePrompt('amazonQChatDeprecationNotice')
                        break
                    }
                }
                break
            }
            case INFO_LINK_CLICK_NOTIFICATION_METHOD:
            case LINK_CLICK_NOTIFICATION_METHOD: {
                const linkParams = message.params as LinkClickParams
                void openWebLink(linkParams.link)
                break
            }
            case STOP_CHAT_RESPONSE: {
                const tabId = (message as StopChatResponseMessage).params.tabId
                const token = chatStreamTokens.get(tabId)
                token?.cancel()
                token?.dispose()
                chatStreamTokens.delete(tabId)
                break
            }
            case chatRequestType.method: {
                const chatParams: ChatParams = { ...message.params }
                const partialResultToken = uuidv4()
                let lastPartialResult: ChatResult | undefined
                const cancellationToken = new CancellationTokenSource()
                chatStreamTokens.set(chatParams.tabId, cancellationToken)

                const chatDisposable = languageClient.onProgress(
                    chatRequestType,
                    partialResultToken,
                    (partialResult: any) =>
                        handlePartialResult<ChatResult>(partialResult, encryptionKey, provider, chatParams.tabId).then(
                            (result) => {
                                lastPartialResult = result
                            }
                        )
                )

                const editor =
                    vscode.window.activeTextEditor ||
                    vscode.window.visibleTextEditors.find((editor) => editor.document.languageId !== 'Log')
                if (editor) {
                    chatParams.cursorState = getCursorState(editor.selections)
                    chatParams.textDocument = { uri: editor.document.uri.toString() }
                }

                const chatRequest = await encryptRequest<ChatParams>(chatParams, encryptionKey)

                // Add detailed logging for SageMaker debugging
                if (process.env.USE_IAM_AUTH === 'true') {
                    languageClient.info(`[SageMaker Debug] Making chat request with IAM auth`)
                    languageClient.info(`[SageMaker Debug] Chat request method: ${chatRequestType.method}`)
                    languageClient.info(
                        `[SageMaker Debug] Original chat params: ${JSON.stringify(
                            {
                                tabId: chatParams.tabId,
                                prompt: chatParams.prompt,
                                // Don't log full textDocument content, just metadata
                                textDocument: chatParams.textDocument
                                    ? { uri: chatParams.textDocument.uri }
                                    : undefined,
                                context: chatParams.context ? `${chatParams.context.length} context items` : undefined,
                            },
                            undefined,
                            2
                        )}`
                    )
                    languageClient.info(
                        `[SageMaker Debug] Environment context: USE_IAM_AUTH=${process.env.USE_IAM_AUTH}, AWS_REGION=${process.env.AWS_REGION}`
                    )
                }

                try {
                    const chatResult = await languageClient.sendRequest<string | ChatResult>(
                        chatRequestType.method,
                        {
                            ...chatRequest,
                            partialResultToken,
                        },
                        cancellationToken.token
                    )

                    // Add response content logging for SageMaker debugging
                    if (process.env.USE_IAM_AUTH === 'true') {
                        languageClient.info(`[SageMaker Debug] Chat response received - type: ${typeof chatResult}`)
                        if (typeof chatResult === 'string') {
                            languageClient.info(
                                `[SageMaker Debug] Chat response (string): ${chatResult.substring(0, 200)}...`
                            )
                        } else if (chatResult && typeof chatResult === 'object') {
                            languageClient.info(
                                `[SageMaker Debug] Chat response (object keys): ${Object.keys(chatResult)}`
                            )
                            if ('message' in chatResult) {
                                languageClient.info(
                                    `[SageMaker Debug] Chat response message: ${JSON.stringify(chatResult.message).substring(0, 200)}...`
                                )
                            }
                        }
                    }

                    await handleCompleteResult<ChatResult>(
                        chatResult,
                        encryptionKey,
                        provider,
                        chatParams.tabId,
                        chatDisposable,
                        languageClient
                    )
                } catch (e) {
                    const errorMsg = `Error occurred during chat request: ${e}`
                    languageClient.info(errorMsg)
                    languageClient.info(
                        `Last result from langauge server: ${JSON.stringify(lastPartialResult, undefined, 2)}`
                    )
                    if (!isValidResponseError(e)) {
                        throw e
                    }
                    await handleCompleteResult<ChatResult>(
                        e.data,
                        encryptionKey,
                        provider,
                        chatParams.tabId,
                        chatDisposable,
                        languageClient
                    )
                } finally {
                    chatStreamTokens.delete(chatParams.tabId)
                }
                break
            }
            case OPEN_FILE_DIALOG: {
                // openFileDialog is the event emitted from webView to open
                // file system
                const result = await languageClient.sendRequest<OpenFileDialogResult>(
                    openFileDialogRequestType.method,
                    message.params
                )
                void provider.webview?.postMessage({
                    command: openFileDialogRequestType.method,
                    params: result,
                })
                break
            }
            case quickActionRequestType.method: {
                const quickActionPartialResultToken = uuidv4()
                const quickActionDisposable = languageClient.onProgress(
                    quickActionRequestType,
                    quickActionPartialResultToken,
                    (partialResult: any) =>
                        handlePartialResult<QuickActionResult>(
                            partialResult,
                            encryptionKey,
                            provider,
                            message.params.tabId
                        )
                )

                const quickActionRequest = await encryptRequest<QuickActionParams>(message.params, encryptionKey)
                const quickActionResult = (await languageClient.sendRequest(quickActionRequestType.method, {
                    ...quickActionRequest,
                    partialResultToken: quickActionPartialResultToken,
                })) as string | ChatResult
                void handleCompleteResult<ChatResult>(
                    quickActionResult,
                    encryptionKey,
                    provider,
                    message.params.tabId,
                    quickActionDisposable,
                    languageClient
                )
                break
            }
            case listRulesRequestType.method:
            case ruleClickRequestType.method:
            case listConversationsRequestType.method:
            case conversationClickRequestType.method:
            case listMcpServersRequestType.method:
            case mcpServerClickRequestType.method:
            case tabBarActionRequestType.method:
                // handling for show_logs button
                if (message.params.action === 'show_logs') {
                    languageClient.info('[VSCode Client] Received show_logs action, showing disclaimer')

                    // Show warning message without buttons - just informational
                    void vscode.window.showWarningMessage(
                        'Log files may contain sensitive information such as account IDs, resource names, and other data. Be careful when sharing these logs.'
                    )

                    // Get the log directory path
                    const logFolderPath = globals.context.logUri?.fsPath
                    const result = { ...message.params, success: false }

                    if (logFolderPath) {
                        // Open the log directory in the OS file explorer directly
                        languageClient.info('[VSCode Client] Opening logs directory')
                        const path = require('path')
                        const logFilePath = path.join(logFolderPath, 'Amazon Q Logs.log')
                        await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(logFilePath))
                        result.success = true
                    } else {
                        // Fallback: show error if log path is not available
                        void vscode.window.showErrorMessage('Log location not available.')
                        languageClient.error('[VSCode Client] Log location not available')
                    }

                    void webview?.postMessage({
                        command: message.command,
                        params: result,
                    })

                    break
                }
            // eslint-disable-next-line no-fallthrough
            case listAvailableModelsRequestType.method:
                await resolveChatResponse(message.command, message.params, languageClient, webview)
                break
            case followUpClickNotificationType.method:
                if (!isValidAuthFollowUpType(message.params.followUp.type)) {
                    void languageClient.sendNotification(followUpClickNotificationType.method, message.params)
                }
                break
            case buttonClickRequestType.method: {
                const buttonResult = await languageClient.sendRequest<ButtonClickResult>(
                    buttonClickRequestType.method,
                    message.params
                )
                if (!buttonResult.success) {
                    languageClient.error(
                        `[VSCode Client] Failed to execute button action: ${buttonResult.failureReason}`
                    )
                }
                break
            }
            default:
                if (isServerEvent(message.command)) {
                    if (enterFocus(message.params)) {
                        await setContext('aws.amazonq.amazonqChatLSP.isFocus', true)
                    } else if (exitFocus(message.params)) {
                        await setContext('aws.amazonq.amazonqChatLSP.isFocus', false)
                    }
                    void languageClient.sendNotification(message.command, message.params)
                }
                break
        }
    }, undefined)

    const registerHandlerWithResponseRouter = (command: string) => {
        const handler = async (params: any, _: any) => {
            const mapErrorType = (type: string | undefined): number => {
                switch (type) {
                    case 'InvalidRequest':
                        return ErrorCodes.InvalidRequest
                    case 'InternalError':
                        return ErrorCodes.InternalError
                    case 'UnknownError':
                    default:
                        return ErrorCodes.UnknownErrorCode
                }
            }
            const requestId = uuidv4()

            void provider.webview?.postMessage({
                requestId: requestId,
                command: command,
                params: params,
            })
            const responsePromise = new Promise<UiMessageResultParams | undefined>((resolve, reject) => {
                const timeout = setTimeout(() => {
                    disposable?.dispose()
                    reject(new Error('Request timed out'))
                }, 30000)

                const disposable = provider.webview?.onDidReceiveMessage((message: any) => {
                    if (message.requestId === requestId) {
                        clearTimeout(timeout)
                        disposable?.dispose()
                        resolve(message.params)
                    }
                })
            })

            const result = await responsePromise

            if (result?.success) {
                return result.result
            } else {
                return new ResponseError(
                    mapErrorType(result?.error.type),
                    result?.error.message ?? 'No response from client'
                )
            }
        }

        languageClient.onRequest(command, handler)
    }

    registerHandlerWithResponseRouter(openTabRequestType.method)
    registerHandlerWithResponseRouter(getSerializedChatRequestType.method)

    languageClient.onRequest(ShowSaveFileDialogRequestType.method, async (params: ShowSaveFileDialogParams) => {
        const filters: Record<string, string[]> = {}
        const formatMappings = [
            { format: 'markdown', key: 'Markdown', extensions: ['md'] },
            { format: 'html', key: 'HTML', extensions: ['html'] },
        ]

        for (const format of params.supportedFormats ?? []) {
            const mapping = formatMappings.find((m) => m.format === format)
            if (mapping) {
                filters[mapping.key] = mapping.extensions
            }
        }

        const saveAtUri = params.defaultUri ? vscode.Uri.parse(params.defaultUri) : vscode.Uri.file('export-chat.md')
        const targetUri = await vscode.window.showSaveDialog({
            filters,
            defaultUri: saveAtUri,
            title: 'Export',
        })

        if (!targetUri) {
            return new ResponseError(LSPErrorCodes.RequestFailed, 'Export failed')
        }

        return {
            targetUri: targetUri.toString(),
        }
    })

    languageClient.onRequest(ShowOpenDialogRequestType.method, async (params: ShowOpenDialogParams) => {
        try {
            const uris = await vscode.window.showOpenDialog({
                canSelectFiles: params.canSelectFiles ?? true,
                canSelectFolders: params.canSelectFolders ?? false,
                canSelectMany: params.canSelectMany ?? false,
                filters: params.filters,
                defaultUri: params.defaultUri ? vscode.Uri.parse(params.defaultUri, false) : undefined,
                title: params.title,
            })
            const urisString = uris?.map((uri) => uri.fsPath)
            return { uris: urisString || [] }
        } catch (err) {
            languageClient.error(`[VSCode Client] Failed to open file dialog: ${(err as Error).message}`)
            return { uris: [] }
        }
    })

    languageClient.onRequest<ShowDocumentParams, ShowDocumentResult>(
        ShowDocumentRequest.method,
        async (params: ShowDocumentParams): Promise<ShowDocumentParams | ResponseError<ShowDocumentResult>> => {
            focusAmazonQPanel().catch((e: Error) => languageClient.error(`[VSCode Client] focusAmazonQPanel() failed`))

            try {
                if (params.external) {
                    const externalUri = parseWebLink(params.uri)
                    if (!externalUri) {
                        return new ResponseError(LSPErrorCodes.RequestFailed, 'Unsupported external link')
                    }

                    // HACK: workaround vscode bug: https://github.com/microsoft/vscode/issues/85930
                    let didOpen: boolean
                    try {
                        didOpen = await openExternal(params.uri as any)
                    } catch {
                        didOpen = await openExternal(externalUri)
                    }
                    return didOpen
                        ? params
                        : new ResponseError(LSPErrorCodes.RequestFailed, 'External link was not opened')
                }

                const uri = vscode.Uri.parse(params.uri)
                const doc = await vscode.workspace.openTextDocument(uri)
                await vscode.window.showTextDocument(doc, { preview: false })
                return params
            } catch (e) {
                return new ResponseError(
                    LSPErrorCodes.RequestFailed,
                    `Failed to open document: ${(e as Error).message}`
                )
            }
        }
    )

    languageClient.onNotification(contextCommandsNotificationType.method, (params: ContextCommandParams) => {
        void provider.webview?.postMessage({
            command: contextCommandsNotificationType.method,
            params: params,
        })
    })

    languageClient.onNotification(
        pinnedContextNotificationType.method,
        (params: ContextCommandParams & { tabId: string; textDocument?: TextDocumentIdentifier }) => {
            const editor = vscode.window.activeTextEditor
            let textDocument = undefined
            let cursorState = undefined
            if (editor && isTextEditor(editor)) {
                textDocument = { uri: editor.document.uri.toString() }
                cursorState = getCursorState(editor.selections)
            }
            void provider.webview?.postMessage({
                command: pinnedContextNotificationType.method,
                params: { ...params, textDocument, cursorState },
            })
        }
    )

    languageClient.onNotification(openFileDiffNotificationType.method, async (params: OpenFileDiffParams) => {
        // Handle both file:// URIs and raw file paths, ensuring proper Windows path handling
        let currentFileUri: vscode.Uri

        // Check if it's already a proper file:// URI
        if (params.originalFileUri.startsWith('file://')) {
            currentFileUri = vscode.Uri.parse(params.originalFileUri)
        } else {
            // Decode URL-encoded characters and treat as file path
            const decodedPath = decodeURIComponent(params.originalFileUri)
            currentFileUri = vscode.Uri.file(decodedPath)
        }

        const originalContent = params.originalFileContent ?? ''
        const fileName = path.basename(currentFileUri.fsPath)

        // Use custom scheme to avoid adding to recent files
        const originalFileUri = vscode.Uri.parse(`amazonq-diff:${fileName}_original_${Date.now()}`)

        // Register content provider for the custom scheme
        const disposable = vscode.workspace.registerTextDocumentContentProvider('amazonq-diff', {
            provideTextDocumentContent: () => originalContent,
        })

        try {
            // Open diff view with custom scheme URI (left) vs current file (right)
            await vscode.commands.executeCommand(
                'vscode.diff',
                originalFileUri,
                currentFileUri,
                `${vscode.workspace.asRelativePath(currentFileUri)} (Original ↔ Current, Editable)`,
                { preview: false }
            )

            // Clean up content provider when diff view is closed
            const cleanupDisposable = vscode.window.onDidChangeVisibleTextEditors(() => {
                const isDiffViewOpen = vscode.window.visibleTextEditors.some(
                    (editor) => editor.document.uri.toString() === originalFileUri.toString()
                )
                if (!isDiffViewOpen) {
                    disposable.dispose()
                    cleanupDisposable.dispose()
                }
            })
        } catch (error) {
            disposable.dispose()
            languageClient.error(`[VSCode Client] Failed to open diff view: ${error}`)
        }
    })

    languageClient.onNotification(chatUpdateNotificationType.method, (params: ChatUpdateParams) => {
        void provider.webview?.postMessage({
            command: chatUpdateNotificationType.method,
            params: params,
        })
    })

    languageClient.onNotification(chatOptionsUpdateType.method, (params: ChatOptionsUpdateParams) => {
        void provider.webview?.postMessage({
            command: chatOptionsUpdateType.method,
            params: params,
        })
    })
}

/** MCP form fields whose values are logged as they are */
const mcpPlainFormFields = ['name', 'transport', 'scope', 'timeout', 'command']
/** MCP form fields that hold env variable name and value pairs */
const mcpEnvFormFields = ['env_variables', 'additional_env_variables']
/** MCP form fields that hold header key and value pairs */
const mcpHeaderFormFields = ['headers', 'additional_headers']
/** Tool permission choices from the MCP permission settings */
const mcpPermissionValues = ['alwaysAllow', 'ask', 'deny']

/**
 * Log text for MCP server arguments. An argument that is only a flag name is kept, and `--name=value` keeps only
 * `--name`. Every other argument can be or contain a value, such as a token, so it is counted instead of logged.
 * Empty arguments are skipped.
 */
function describeMcpArgsForLog(args: any[]): string {
    const kept: string[] = []
    let hidden = 0
    for (const arg of args) {
        const text = String(arg?.arg_key ?? '')
        const flagName = text.split('=')[0]
        if (text === '') {
            continue
        } else if (/^--[A-Za-z0-9][A-Za-z0-9._-]*$/.test(flagName)) {
            kept.push(flagName)
        } else if (/^-[A-Za-z]$/.test(text) || text === '--') {
            kept.push(text)
        } else {
            hidden++
        }
    }
    if (hidden > 0) {
        kept.push(`(${hidden} ${hidden === 1 ? 'value' : 'values'} hidden)`)
    }
    return kept.join(' ')
}

/** Log text for an MCP server URL. Any part after the host can hold a token, so only the origin is included. */
function describeMcpUrlForLog(url: unknown): string {
    try {
        return new URL(typeof url === 'string' ? url : '').origin
    } catch {
        return '(invalid URL)'
    }
}

/**
 * Copy of a chat webview message for logging. For MCP settings messages, a form field's value is logged only when
 * the field is known not to hold a token. The URL keeps only its origin, arguments keep only flag names, env
 * variables and headers keep only their names, and the value of any other field is hidden. Other messages are
 * logged as they are.
 */
export function describeChatMessageForLog(message: any): any {
    const optionsValues = message?.params?.optionsValues
    if (message?.command !== mcpServerClickRequestType.method || !optionsValues || typeof optionsValues !== 'object') {
        return message
    }
    const namesOf = (value: any, nameKey: string) =>
        Array.isArray(value) ? value.map((item) => item?.[nameKey]) : '(hidden)'
    const loggedValues: Record<string, any> = {}
    for (const [field, value] of Object.entries(optionsValues)) {
        if (mcpPlainFormFields.includes(field)) {
            loggedValues[field] = value
        } else if (field === 'url') {
            loggedValues[field] = describeMcpUrlForLog(value)
        } else if (field === 'args') {
            loggedValues[field] = Array.isArray(value) ? describeMcpArgsForLog(value) : '(hidden)'
        } else if (mcpEnvFormFields.includes(field)) {
            loggedValues[field] = namesOf(value, 'env_var_name')
        } else if (mcpHeaderFormFields.includes(field)) {
            loggedValues[field] = namesOf(value, 'key')
        } else if (typeof value === 'string' && mcpPermissionValues.includes(value)) {
            loggedValues[field] = value
        } else {
            loggedValues[field] = '(hidden)'
        }
    }
    return { ...message, params: { ...message.params, optionsValues: loggedValues } }
}

function isServerEvent(command: string) {
    return command.startsWith('aws/chat/') || command === 'telemetry/event'
}

function enterFocus(params: any) {
    return params.name === 'enterFocus'
}

function exitFocus(params: any) {
    return params.name === 'exitFocus'
}

/**
 * Decodes partial chat responses from the language server before sending them to mynah UI
 */
async function handlePartialResult<T extends ChatResult>(
    partialResult: string | T,
    encryptionKey: Buffer | undefined,
    provider: AmazonQChatViewProvider,
    tabId: string
) {
    const decryptedMessage = await decryptResponse<T>(partialResult, encryptionKey)

    // This is to filter out the message containing findings from CodeReview tool to update CodeIssues panel
    decryptedMessage.additionalMessages = decryptedMessage.additionalMessages?.filter(
        (message) =>
            !(
                message.messageId !== undefined &&
                (message.messageId.endsWith(CodeWhispererConstants.codeReviewFindingsSuffix) ||
                    message.messageId.endsWith(CodeWhispererConstants.displayFindingsSuffix))
            )
    )

    if (decryptedMessage.body !== undefined) {
        void provider.webview?.postMessage({
            command: chatRequestType.method,
            params: decryptedMessage,
            isPartialResult: true,
            tabId: tabId,
        })
    }
    return decryptedMessage
}

/**
 * Decodes the final chat responses from the language server before sending it to mynah UI.
 * Once this is called the answer response is finished
 */
async function handleCompleteResult<T extends ChatResult>(
    result: string | T,
    encryptionKey: Buffer | undefined,
    provider: AmazonQChatViewProvider,
    tabId: string,
    disposable: Disposable,
    languageClient: BaseLanguageClient
) {
    const decryptedMessage = await decryptResponse<T>(result, encryptionKey)

    await handleSecurityFindings(decryptedMessage, languageClient)

    void provider.webview?.postMessage({
        command: chatRequestType.method,
        params: decryptedMessage,
        tabId: tabId,
    })

    // only add the reference log once the request is complete, otherwise we will get duplicate log items
    for (const ref of decryptedMessage.codeReference ?? []) {
        ReferenceLogViewProvider.instance.addReferenceLog(referenceLogText(ref))
    }
    disposable.dispose()
}

const securityFindingsLimits = {
    bodyLength: 10 * 1024 * 1024,
    groups: 10_000,
    issues: 10_000,
    pathLength: 32_768,
    shortTextLength: 4_096,
    textLength: 1024 * 1024,
    suggestedFixLength: 5 * 1024 * 1024,
} as const

type UnknownRecord = Record<string, unknown>

function asRecord(value: unknown): UnknownRecord {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Expected an object')
    }
    return value as UnknownRecord
}

function asOptionalRecord(value: unknown): UnknownRecord {
    return value === undefined || value === null ? {} : asRecord(value)
}

function asBoundedString(value: unknown, maxLength: number): string {
    if (typeof value !== 'string' || value.length > maxLength) {
        throw new Error('Expected a bounded string')
    }
    return value
}

function asOptionalBoundedString(value: unknown, maxLength: number): string | undefined {
    return value === undefined || value === null ? undefined : asBoundedString(value, maxLength)
}

function parseSuggestedFixes(value: unknown): CodeScanIssue['suggestedFixes'] {
    if (value === undefined || value === null) {
        return []
    }
    if (!Array.isArray(value) || value.length > securityFindingsLimits.issues) {
        throw new Error('Invalid suggested fixes')
    }

    return value.flatMap((candidate) => {
        if (candidate === undefined || candidate === null) {
            return []
        }
        if (typeof candidate === 'string') {
            return [{ description: asBoundedString(candidate, securityFindingsLimits.suggestedFixLength) }]
        }

        const fix = asRecord(candidate)
        const description = asOptionalBoundedString(fix.description, securityFindingsLimits.textLength) ?? ''
        const code = asOptionalBoundedString(fix.code, securityFindingsLimits.suggestedFixLength)
        const references = parseReferences(fix.references)
        return [
            {
                description,
                ...(code === undefined ? {} : { code }),
                ...(references === undefined ? {} : { references }),
            },
        ]
    })
}

function parseReferences(
    value: unknown
): NonNullable<CodeScanIssue['suggestedFixes'][number]['references']> | undefined {
    if (value === undefined || value === null) {
        return undefined
    }
    if (!Array.isArray(value) || value.length > securityFindingsLimits.issues) {
        throw new Error('Invalid suggested fix references')
    }

    return value.flatMap((candidate) => {
        if (candidate === undefined || candidate === null) {
            return []
        }
        const reference = asRecord(candidate)
        const span = asOptionalRecord(reference.recommendationContentSpan)
        const start = span.start
        const end = span.end
        if (
            (start !== undefined || end !== undefined) &&
            (!Number.isSafeInteger(start) ||
                !Number.isSafeInteger(end) ||
                (start as number) < 0 ||
                (end as number) < (start as number))
        ) {
            throw new Error('Invalid suggested fix reference span')
        }

        return [
            {
                licenseName: asOptionalBoundedString(reference.licenseName, securityFindingsLimits.shortTextLength),
                repository: asOptionalBoundedString(reference.repository, securityFindingsLimits.textLength),
                url: asOptionalBoundedString(reference.url, securityFindingsLimits.textLength),
                ...(start === undefined
                    ? {}
                    : { recommendationContentSpan: { start: start as number, end: end as number } }),
            },
        ]
    })
}

function parseSecurityIssue(value: unknown): CodeScanIssue {
    const issue = asRecord(value)
    const startLine = issue.startLine
    const endLine = issue.endLine
    if (
        !Number.isSafeInteger(startLine) ||
        !Number.isSafeInteger(endLine) ||
        (startLine as number) < 0 ||
        (endLine as number) < (startLine as number)
    ) {
        throw new Error('Invalid finding line range')
    }

    const description = asOptionalRecord(issue.description)
    const recommendation = asOptionalRecord(issue.recommendation)
    const severity = asBoundedString(issue.severity, securityFindingsLimits.shortTextLength)
    if (!(severities as readonly string[]).includes(severity)) {
        throw new Error('Invalid finding severity')
    }

    if (
        issue.relatedVulnerabilities !== undefined &&
        issue.relatedVulnerabilities !== null &&
        (!Array.isArray(issue.relatedVulnerabilities) || issue.relatedVulnerabilities.length > 1_000)
    ) {
        throw new Error('Invalid related vulnerabilities')
    }
    const autoDetected = issue.autoDetected === null ? undefined : issue.autoDetected
    if (autoDetected !== undefined && typeof autoDetected !== 'boolean') {
        throw new Error('Invalid auto-detected flag')
    }
    const relatedVulnerabilities = (issue.relatedVulnerabilities ?? []).flatMap((candidate) =>
        candidate === undefined || candidate === null
            ? []
            : [asBoundedString(candidate, securityFindingsLimits.shortTextLength)]
    )

    return {
        startLine: startLine as number,
        endLine: endLine as number,
        comment: asOptionalBoundedString(issue.comment, securityFindingsLimits.textLength) ?? '',
        title: asBoundedString(issue.title, securityFindingsLimits.shortTextLength),
        description: {
            text: asOptionalBoundedString(description.text, securityFindingsLimits.textLength) ?? '',
            markdown: asOptionalBoundedString(description.markdown, securityFindingsLimits.textLength) ?? '',
        },
        detectorId: asOptionalBoundedString(issue.detectorId, securityFindingsLimits.shortTextLength) ?? '',
        detectorName: asOptionalBoundedString(issue.detectorName, securityFindingsLimits.shortTextLength) ?? '',
        findingId: asBoundedString(issue.findingId, securityFindingsLimits.shortTextLength),
        ruleId: asOptionalBoundedString(issue.ruleId, securityFindingsLimits.shortTextLength),
        relatedVulnerabilities,
        severity,
        recommendation: {
            text: asOptionalBoundedString(recommendation.text, securityFindingsLimits.textLength) ?? '',
            url: asOptionalBoundedString(recommendation.url, securityFindingsLimits.textLength) ?? '',
        },
        suggestedFixes: parseSuggestedFixes(issue.suggestedFixes),
        visible: false,
        scanJobId: asOptionalBoundedString(issue.scanJobId, securityFindingsLimits.shortTextLength) ?? '',
        language: asOptionalBoundedString(issue.language, securityFindingsLimits.shortTextLength) ?? '',
        fixJobId: asOptionalBoundedString(issue.fixJobId, securityFindingsLimits.shortTextLength),
        autoDetected,
        findingContext: asOptionalBoundedString(issue.findingContext, securityFindingsLimits.shortTextLength),
    }
}

function parseSecurityFindings(body: string): {
    findings: AggregatedCodeScanIssue[]
    malformedFindingsCount: number
} {
    if (body.length > securityFindingsLimits.bodyLength) {
        throw new Error('Security findings message is too large')
    }

    const parsed: unknown = JSON.parse(body)
    if (!Array.isArray(parsed) || parsed.length > securityFindingsLimits.groups) {
        throw new Error('Invalid security findings message')
    }

    let issueCount = 0
    let malformedFindingsCount = 0
    const findings: AggregatedCodeScanIssue[] = []
    for (const candidate of parsed) {
        try {
            const group = asRecord(candidate)
            if (!Array.isArray(group.issues)) {
                throw new TypeError('Invalid security findings group')
            }
            issueCount += group.issues.length
            if (issueCount > securityFindingsLimits.issues) {
                throw new Error('Too many security findings')
            }

            const issues: CodeScanIssue[] = []
            for (const issue of group.issues) {
                try {
                    issues.push(parseSecurityIssue(issue))
                } catch {
                    malformedFindingsCount++
                }
            }
            findings.push({
                filePath: asBoundedString(group.filePath, securityFindingsLimits.pathLength),
                issues,
            })
        } catch (error) {
            if (error instanceof Error && error.message === 'Too many security findings') {
                throw error
            }
            const rawIssues =
                candidate && typeof candidate === 'object' && !Array.isArray(candidate)
                    ? (candidate as UnknownRecord).issues
                    : undefined
            const rawIssueCount = Array.isArray(rawIssues) ? rawIssues.length : 1
            malformedFindingsCount += rawIssueCount
        }
    }
    return { findings, malformedFindingsCount }
}

export async function handleSecurityFindings(
    decryptedMessage: { additionalMessages?: ChatMessage[] },
    languageClient: BaseLanguageClient
): Promise<void> {
    if (decryptedMessage.additionalMessages === undefined || decryptedMessage.additionalMessages.length === 0) {
        return
    }
    for (let i = decryptedMessage.additionalMessages.length - 1; i >= 0; i--) {
        const message = decryptedMessage.additionalMessages[i]
        if (
            message.messageId !== undefined &&
            (message.messageId.endsWith(CodeWhispererConstants.codeReviewFindingsSuffix) ||
                message.messageId.endsWith(CodeWhispererConstants.displayFindingsSuffix))
        ) {
            if (message.body !== undefined) {
                try {
                    const { findings: aggregatedCodeScanIssues, malformedFindingsCount } = parseSecurityFindings(
                        message.body
                    )
                    if (malformedFindingsCount > 0) {
                        languageClient.warn('Ignoring malformed security findings')
                    }
                    const validatedCodeScanIssues: AggregatedCodeScanIssue[] = []
                    let ignoredFindingsCount = 0
                    let outsideWorkspaceFindingsCount = 0
                    for (const aggregatedCodeScanIssue of aggregatedCodeScanIssues) {
                        const resolvedFilePath = await resolveWorkspaceFilePath(aggregatedCodeScanIssue.filePath)
                        if (!resolvedFilePath) {
                            ignoredFindingsCount += aggregatedCodeScanIssue.issues.length
                            outsideWorkspaceFindingsCount += aggregatedCodeScanIssue.issues.length
                            languageClient.warn('Ignoring security findings for a file outside the open workspace')
                            continue
                        }

                        // VS Code may canonicalize a document path (for example when the workspace is opened
                        // through a symlink). Store the path VS Code uses so hover, code actions, diagnostics,
                        // and document-change events can use a fast lexical lookup without filesystem calls.
                        const document = await vscode.workspace.openTextDocument(resolvedFilePath)
                        const validatedCodeScanIssue = {
                            ...aggregatedCodeScanIssue,
                            filePath: document.fileName,
                            filePathAliases: Array.from(
                                new Set([aggregatedCodeScanIssue.filePath, resolvedFilePath])
                            ).filter((filePath) => filePath !== document.fileName),
                            issues: aggregatedCodeScanIssue.issues.map((issue) => ({
                                ...issue,
                                codeAnalysisScope: CodeAnalysisScope.AGENTIC,
                            })),
                        }
                        validatedCodeScanIssue.issues = validatedCodeScanIssue.issues.filter((issue) => {
                            if (issue.startLine > document.lineCount || issue.endLine > document.lineCount) {
                                languageClient.warn(
                                    'Ignoring security finding with a line range outside the target document'
                                )
                                return false
                            }
                            const isIssueTitleIgnored = CodeWhispererSettings.instance
                                .getIgnoredSecurityIssues()
                                .includes(issue.title)
                            const isSingleIssueIgnored = CommentUtils.detectCommentAboveLine(
                                document,
                                issue.startLine,
                                CodeWhispererConstants.amazonqIgnoreNextLine
                            )

                            issue.visible = !isIssueTitleIgnored && !isSingleIssueIgnored
                            return true
                        })
                        validatedCodeScanIssues.push(validatedCodeScanIssue)
                    }
                    initSecurityScanRender(
                        validatedCodeScanIssues,
                        undefined,
                        CodeAnalysisScope.AGENTIC,
                        message.messageId.endsWith(CodeWhispererConstants.codeReviewFindingsSuffix),
                        ignoredFindingsCount
                    )
                    if (outsideWorkspaceFindingsCount > 0) {
                        void vscode.window.showWarningMessage(
                            `${outsideWorkspaceFindingsCount} Amazon Q security ${
                                outsideWorkspaceFindingsCount === 1 ? 'finding was' : 'findings were'
                            } ignored because ${
                                outsideWorkspaceFindingsCount === 1 ? 'the target file is' : 'their target files are'
                            } outside the open workspace.`
                        )
                    }
                    SecurityIssueTreeViewProvider.focus()
                } catch (e) {
                    languageClient.info('Failed to parse findings')
                }
            }
            decryptedMessage.additionalMessages.splice(i, 1)
        }
    }
}

async function resolveChatResponse(
    requestMethod: string,
    params: any,
    languageClient: BaseLanguageClient,
    webview: vscode.Webview | undefined
) {
    const result = await languageClient.sendRequest(requestMethod, params)
    void webview?.postMessage({
        command: requestMethod,
        params: result,
    })
}
