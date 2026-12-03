/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    EventEmitter,
    CancellationToken,
    WebviewView,
    WebviewViewProvider,
    WebviewViewResolveContext,
    Uri,
    Webview,
} from 'vscode'
import * as path from 'path'
import * as os from 'os'
import * as crypto from 'crypto'
import {
    globals,
    isSageMaker,
    AmazonQPromptSettings,
    LanguageServerResolver,
    amazonqMark,
    getLogger,
} from 'aws-core-vscode/shared'
import { AuthUtil, RegionProfile } from 'aws-core-vscode/codewhisperer'
import { featureConfig } from 'aws-core-vscode/amazonq'
import { BaseLanguageClient } from 'vscode-languageclient'

/** Id of the script element that loads the Chat UI bundle. */
const chatUiScriptElementId = 'amazonq-chat-ui-script'

/**
 * Command of the message the chat page sends when one of its script files does not load,
 * or when its policy does not allow something.
 */
const chatPageLoadReportCommand = 'chatPageLoadReport'

/** The chat page reports at most this many things its policy does not allow. */
const maxChatPagePolicyReports = 10

/**
 * Describes a load report from the chat page for the log, or returns undefined for any other message.
 * The reported values come from the page, so they are shortened and limited to printable characters.
 */
export function describeChatPageLoadReport(message: any): { level: 'error' | 'warn'; text: string } | undefined {
    if (message?.command !== chatPageLoadReportCommand) {
        return undefined
    }
    const printable = (value: unknown) =>
        (typeof value === 'string' ? value : '')
            .split(/[?#]/)[0]
            .replace(/[^\x20-\x7e]/g, '?')
            .slice(0, 200)

    switch (message.params?.source) {
        case 'chatUiScript':
            return { level: 'error', text: 'the Chat UI script did not load' }
        case 'chatUiNotDefined':
            return { level: 'error', text: 'the Chat UI script loaded without defining the Chat UI' }
        case 'connectorAdapter':
            return { level: 'error', text: 'the connector adapter script did not load' }
        case 'policy':
            return {
                level: 'warn',
                text: `the page policy did not allow "${printable(message.params.blockedUri)}" (${printable(message.params.directive)})`,
            }
        default:
            return undefined
    }
}

export class AmazonQChatViewProvider implements WebviewViewProvider {
    public static readonly viewType = 'aws.amazonq.AmazonQChatView'
    private readonly onDidResolveWebviewEmitter = new EventEmitter<void>()
    public readonly onDidResolveWebview = this.onDidResolveWebviewEmitter.event

    webviewView?: WebviewView
    webview?: Webview

    connectorAdapterPath?: string
    uiPath?: string

    constructor(
        private readonly mynahUIPath: string,
        private readonly languageClient: BaseLanguageClient
    ) {}

    public async resolveWebviewView(
        webviewView: WebviewView,
        context: WebviewViewResolveContext,
        _token: CancellationToken
    ) {
        const lspDir = Uri.file(LanguageServerResolver.defaultDir())
        const dist = Uri.joinPath(globals.context.extensionUri, 'dist')
        const bundledResources = Uri.joinPath(globals.context.extensionUri, 'resources/language-server')
        let resourcesRoots = [lspDir, dist]
        const resolvedMynahUIPath = path.resolve(this.mynahUIPath)
        if (resolvedMynahUIPath.startsWith(globals.context.extensionUri.fsPath)) {
            getLogger('amazonqLsp').info(`Using bundled webview resources ${bundledResources.fsPath}`)
            resourcesRoots = [bundledResources, dist]
        } else {
            // The UI file is outside the extension directory (e.g. a local dev override),
            // so its directory must be added to resource roots to avoid 401 errors.
            const dir = path.dirname(resolvedMynahUIPath)
            getLogger('amazonqLsp').info(`Adding external webview resource root: ${dir}`)
            resourcesRoots.push(Uri.file(dir))
        }

        webviewView.webview.options = {
            enableScripts: true,
            enableCommandUris: true,
            localResourceRoots: resourcesRoots,
        }

        const source = 'vue/src/amazonq/webview/ui/amazonq-ui-connector-adapter.js' // Sent to dist/vue folder in webpack.
        const serverHostname = process.env.WEBPACK_DEVELOPER_SERVER

        this.connectorAdapterPath =
            serverHostname !== undefined
                ? `${serverHostname}/${source}`
                : webviewView.webview.asWebviewUri(Uri.joinPath(dist, source)).toString()
        this.uiPath = webviewView.webview.asWebviewUri(Uri.file(this.mynahUIPath)).toString()
        const cspSource = webviewView.webview.cspSource

        webviewView.webview.onDidReceiveMessage((message) => {
            const report = describeChatPageLoadReport(message)
            if (report?.level === 'error') {
                getLogger('amazonqLsp').error(
                    'Amazon Q chat page: %s (Chat UI script: %s, connector adapter script: %s, script sources: %s)',
                    report.text,
                    this.uiPath,
                    this.connectorAdapterPath,
                    cspSource
                )
            } else if (report) {
                getLogger('amazonqLsp').warn('Amazon Q chat page: %s', report.text)
            }
        })

        webviewView.webview.html = await this.getWebviewContent(cspSource)

        this.webviewView = webviewView
        this.webview = this.webviewView.webview

        this.onDidResolveWebviewEmitter.fire()
        performance.mark(amazonqMark.open)
    }

    private async getWebviewContent(cspSource: string) {
        const featureConfigData = await featureConfig.getFeatureConfigs()

        const isSM = isSageMaker('SMAI')
        const isSMUS = isSageMaker('SMUS')
        const disabledCommands = isSM ? `['/dev', '/transform', '/test', '/review', '/doc']` : '[]'
        const disclaimerAcknowledged = !AmazonQPromptSettings.instance.isPromptEnabled('amazonQChatDisclaimer')
        const pairProgrammingAcknowledged =
            !AmazonQPromptSettings.instance.isPromptEnabled('amazonQChatPairProgramming')
        const deprecationNoticeAcknowledged =
            !AmazonQPromptSettings.instance.isPromptEnabled('amazonQChatDeprecationNotice')
        const welcomeCount = globals.globalState.tryGet('aws.amazonq.welcomeChatShowCount', Number, 0)
        const modelSelectionEnabled =
            this.languageClient.initializeResult?.awsServerCapabilities?.chatOptions?.modelSelection ?? false

        // only show profile card when the two conditions
        //  1. profile count >= 2
        //  2. not default (fallback) which has empty arn
        let regionProfile: RegionProfile | undefined = AuthUtil.instance.regionProfileManager.activeRegionProfile
        if (AuthUtil.instance.regionProfileManager.profiles.length === 1) {
            regionProfile = undefined
        }

        const regionProfileString: string = JSON.stringify(regionProfile)

        const entrypoint = process.env.WEBPACK_DEVELOPER_SERVER
            ? 'http://localhost:8080'
            : 'https://file+.vscode-resource.vscode-cdn.net'

        // Script files are allowed by origin: the webview's resource origin, and in developer mode also the
        // developer server. The startup script in the page is allowed by this value, which is generated for each page.
        const scriptFileSources = process.env.WEBPACK_DEVELOPER_SERVER ? `${cspSource} ${entrypoint}` : cspSource
        const scriptNonce = crypto.randomBytes(32).toString('base64')

        const contentPolicy = `default-src ${entrypoint} data: blob: 'unsafe-inline';
            script-src ${scriptFileSources} 'nonce-${scriptNonce}';`

        return `
        <!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <meta http-equiv="Content-Security-Policy" content="${contentPolicy}">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Chat</title>
            <style>
                body,
                html {
                    background-color: var(--mynah-color-bg);
                    color: var(--mynah-color-text-default);
                    height: 100%;
                    width: 100%;
                    overflow: hidden;
                    margin: 0;
                    padding: 0;
                }
            </style>
        </head>
        <body>
            <script type="text/javascript" id="${chatUiScriptElementId}" src="${this.uiPath?.toString()}" defer></script>
            <script type="text/javascript" src="${this.connectorAdapterPath?.toString()}"></script>
            <script type="text/javascript" nonce="${scriptNonce}">
                // The nonce is only needed to start this script.
                document.currentScript.removeAttribute('nonce')

                const vscodeApi = acquireVsCodeApi()
                const chatUiScript = document.getElementById('${chatUiScriptElementId}')

                // Report a script file that does not load, or something the page policy does not allow, for the extension log.
                const reportToExtension = (params) => vscodeApi.postMessage({ command: '${chatPageLoadReportCommand}', params })
                // Reported values leave the page shortened, and without a query string or fragment.
                const shorten = (value) => String(value).split(/[?#]/)[0].slice(0, 200)
                chatUiScript.addEventListener('error', () => reportToExtension({ source: 'chatUiScript' }))
                if (typeof HybridChatAdapter === 'undefined') {
                    reportToExtension({ source: 'connectorAdapter' })
                }
                let policyReportCount = 0
                document.addEventListener('securitypolicyviolation', (event) => {
                    if (policyReportCount++ < ${maxChatPagePolicyReports}) {
                        reportToExtension({ source: 'policy', directive: shorten(event.violatedDirective), blockedUri: shorten(event.blockedURI) })
                    }
                })

                let qChat = undefined
                const init = () => {
                    if (typeof amazonQChat === 'undefined') {
                        reportToExtension({ source: 'chatUiNotDefined' })
                    }
                    const hybridChatConnector = new HybridChatAdapter(${(await AuthUtil.instance.getChatAuthState()).amazonQ === 'connected'},${featureConfigData},${welcomeCount},${disclaimerAcknowledged},${regionProfileString},${disabledCommands},${isSMUS},${isSM},vscodeApi.postMessage)
                    const commands = [hybridChatConnector.initialQuickActions[0]]
                    qChat = amazonQChat.createChat(vscodeApi, {os: "${os.platform()}", disclaimerAcknowledged: ${disclaimerAcknowledged}, pairProgrammingAcknowledged: ${pairProgrammingAcknowledged}, deprecationNoticeAcknowledged: ${deprecationNoticeAcknowledged}, agenticMode: true, quickActionCommands: commands, modelSelectionEnabled: ${modelSelectionEnabled}}, hybridChatConnector, ${JSON.stringify(featureConfigData)});
                }
                // Start now if the Chat UI bundle has already run, otherwise when it loads.
                if (typeof amazonQChat === 'undefined') {
                    chatUiScript.addEventListener('load', init)
                } else {
                    init()
                }
                window.addEventListener('message', (event) => {
                    /**
                     * special handler that "simulates" reloading the webview when a profile changes.
                     * required because chat-client relies on initializedResult from the lsp that
                     * are only sent once
                     *
                     * References:
                     *   closing tabs: https://github.com/aws/mynah-ui/blob/de736b52f369ba885cd19f33ac86c6f57b4a3134/docs/USAGE.md#removing-a-tab-programmatically-
                     *   opening tabs: https://github.com/aws/aws-toolkit-vscode/blob/c22efa03e73b241564c8051c35761eb8620edb83/packages/amazonq/test/e2e/amazonq/framework/framework.ts#L98
                     */
                    if (event.data.command === 'reload' && qChat) {
                        // close all previous tabs
                        Object.keys(qChat.getAllTabs()).forEach(tabId => qChat.removeTab(tabId, qChat.lastEventId));

                        // open a new "initial" tab
                        ;(document.querySelectorAll('.mynah-nav-tabs-wrapper > button.mynah-button')[0]).click()
                    }
                });
            </script>
        </body>
        </html>`
    }

    async refreshWebview() {
        if (this.webview) {
            // post a message to the webview telling it to reload
            void this.webview?.postMessage({
                command: 'reload',
            })
        }
    }
}
