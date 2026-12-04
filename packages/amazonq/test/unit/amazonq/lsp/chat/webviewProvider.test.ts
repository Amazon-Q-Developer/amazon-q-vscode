/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert'
import * as path from 'path'
import * as sinon from 'sinon'
import { JSDOM, ResourceLoader, VirtualConsole } from 'jsdom'
import { Uri, WebviewView } from 'vscode'
import { BaseLanguageClient } from 'vscode-languageclient'
import { AuthUtil } from 'aws-core-vscode/codewhisperer'
import { featureConfig } from 'aws-core-vscode/amazonq'
import { AmazonQPromptSettings, globals } from 'aws-core-vscode/shared'
import { getTestLogger } from 'aws-core-vscode/test'
import { AmazonQChatViewProvider, describeChatPageLoadReport } from '../../../../../src/lsp/chat/webviewProvider'

describe('AmazonQChatViewProvider', () => {
    let sandbox: sinon.SinonSandbox

    beforeEach(() => {
        sandbox = sinon.createSandbox()
        sandbox.stub(featureConfig, 'getFeatureConfigs').resolves('{}')
        sandbox.stub(globals.globalState, 'tryGet').returns(0)
        sandbox.replaceGetter(AuthUtil, 'instance', () => {
            return {
                getChatAuthState: sandbox.stub().resolves({ amazonQ: 'connected' }),
                regionProfileManager: {
                    activeRegionProfile: undefined,
                    profiles: [],
                },
            } as unknown as AuthUtil
        })
    })

    afterEach(() => {
        sandbox.restore()
    })

    it('forwards the old and new prompt acknowledgements independently', async () => {
        const isPromptEnabled = sandbox.stub()
        isPromptEnabled.withArgs('amazonQChatDisclaimer').returns(false)
        isPromptEnabled.withArgs('amazonQChatPairProgramming').returns(false)
        isPromptEnabled.withArgs('amazonQChatDeprecationNotice').returns(true)
        sandbox.replaceGetter(AmazonQPromptSettings, 'instance', () => {
            return {
                isPromptEnabled,
            } as unknown as AmazonQPromptSettings
        })

        const provider = new AmazonQChatViewProvider('', {} as BaseLanguageClient)
        const content = await (provider as any).getWebviewContent("'self' https://*.vscode-cdn.net")

        sinon.assert.match(content, 'disclaimerAcknowledged: true')
        sinon.assert.match(content, 'pairProgrammingAcknowledged: true')
        sinon.assert.match(content, 'deprecationNoticeAcknowledged: false')
    })

    it('forwards an acknowledged deprecation notice independently from the old feature card', async () => {
        const isPromptEnabled = sandbox.stub()
        isPromptEnabled.withArgs('amazonQChatDisclaimer').returns(false)
        isPromptEnabled.withArgs('amazonQChatPairProgramming').returns(true)
        isPromptEnabled.withArgs('amazonQChatDeprecationNotice').returns(false)
        sandbox.replaceGetter(AmazonQPromptSettings, 'instance', () => {
            return {
                isPromptEnabled,
            } as unknown as AmazonQPromptSettings
        })

        const provider = new AmazonQChatViewProvider('', {} as BaseLanguageClient)
        const content = await (provider as any).getWebviewContent("'self' https://*.vscode-cdn.net")

        sinon.assert.match(content, 'disclaimerAcknowledged: true')
        sinon.assert.match(content, 'pairProgrammingAcknowledged: false')
        sinon.assert.match(content, 'deprecationNoticeAcknowledged: true')
    })

    describe('page scripts', () => {
        const resourceOrigin = 'https://file+.vscode-resource.vscode-cdn.net'
        const cspSource = "'self' https://*.vscode-cdn.net"
        const developerServer = 'http://localhost:8080'
        const loadReportCommand = 'chatPageLoadReport'

        // Stand-ins for the two script files of the page.
        const chatUiFile = `window.amazonQChat = {
            createChat: () => {
                window.chatStarts = (window.chatStarts || 0) + 1
                return {
                    lastEventId: 'last-event',
                    getAllTabs: () => ({ 'tab-1': {}, 'tab-2': {} }),
                    removeTab: (tabId, eventId) => {
                        window.removedTabs = (window.removedTabs || []).concat(tabId + ' ' + eventId)
                    },
                }
            },
        }`
        const connectorAdapterFile = `window.HybridChatAdapter = class {
            constructor() {
                this.initialQuickActions = [{}]
            }
        }`

        interface PageElement {
            name: string
            attributes: Map<string, string>
        }

        interface PageScript extends PageElement {
            body: string
        }

        interface LoadedPage {
            window: JSDOM['window']
            /** Messages the page sent to the extension. */
            messages: any[]
        }

        let developerServerSetting: string | undefined
        let provider: AmazonQChatViewProvider
        let sendToExtension: (message: any) => void
        let loadedPages: JSDOM[]

        beforeEach(() => {
            developerServerSetting = process.env.WEBPACK_DEVELOPER_SERVER
            delete process.env.WEBPACK_DEVELOPER_SERVER
            loadedPages = []
            sandbox.replaceGetter(AmazonQPromptSettings, 'instance', () => {
                return {
                    isPromptEnabled: sandbox.stub().returns(false),
                } as unknown as AmazonQPromptSettings
            })
        })

        afterEach(() => {
            for (const page of loadedPages) {
                page.window.close()
            }
            if (developerServerSetting === undefined) {
                delete process.env.WEBPACK_DEVELOPER_SERVER
            } else {
                process.env.WEBPACK_DEVELOPER_SERVER = developerServerSetting
            }
        })

        async function generatePage(): Promise<string> {
            let html = ''
            let listening = false
            const webviewView = {
                webview: {
                    options: {},
                    get html() {
                        return html
                    },
                    set html(value: string) {
                        assert.ok(listening, 'the extension should listen for messages before the page is set')
                        html = value
                    },
                    cspSource,
                    asWebviewUri: (uri: Uri) => Uri.parse(`${resourceOrigin}/${path.posix.basename(uri.path)}`),
                    onDidReceiveMessage: (listener: (message: any) => void) => {
                        listening = true
                        sendToExtension = listener
                        return { dispose: () => {} }
                    },
                },
            } as unknown as WebviewView

            provider = new AmazonQChatViewProvider('/lsp/clients/amazonq-ui.js', {} as BaseLanguageClient)
            await provider.resolveWebviewView(webviewView, {} as any, {} as any)

            return webviewView.webview.html
        }

        /**
         * Loads the page in a document that runs its scripts. A script file that is not given does not load.
         */
        async function loadPage(
            html: string,
            files: { chatUi?: string; connectorAdapter?: string }
        ): Promise<LoadedPage> {
            const messages: any[] = []
            const fileName = (url: string | undefined) => path.posix.basename(new URL(url ?? '').pathname)
            const fileContents = new Map([
                [fileName(provider.uiPath), files.chatUi],
                [fileName(provider.connectorAdapterPath), files.connectorAdapter],
            ])
            class PageFiles extends ResourceLoader {
                override fetch(url: string): any {
                    const content = fileContents.get(fileName(url))
                    return content === undefined
                        ? Promise.reject(new Error(`${url} does not load`))
                        : Promise.resolve(Buffer.from(content))
                }
            }

            const page = new JSDOM(html, {
                url: 'https://chat-page.test/',
                runScripts: 'dangerously',
                resources: new PageFiles(),
                virtualConsole: new VirtualConsole(),
                beforeParse: (window) => {
                    let acquired = false
                    window.acquireVsCodeApi = () => {
                        // As in a webview, the API can be acquired once for each page.
                        if (acquired) {
                            throw new Error('An instance of the VS Code API has already been acquired')
                        }
                        acquired = true
                        return { postMessage: (message: any) => messages.push(JSON.parse(JSON.stringify(message))) }
                    }
                },
            })
            loadedPages.push(page)
            await new Promise((resolve) => page.window.addEventListener('load', resolve))

            return { window: page.window, messages }
        }

        function parseAttributes(text: string): Map<string, string> {
            const attributes = new Map<string, string>()
            for (const match of text.matchAll(/([^\s="]+)(?:="([^"]*)")?/g)) {
                attributes.set(match[1].toLowerCase(), match[2] ?? '')
            }
            return attributes
        }

        function getScripts(html: string): PageScript[] {
            return Array.from(html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g), (match) => {
                return { name: 'script', attributes: parseAttributes(match[1]), body: match[2] }
            })
        }

        function getElements(html: string): PageElement[] {
            // Script and style text is not markup.
            const markup = html.replace(/(<(script|style)[^>]*>)[\s\S]*?(<\/\2>)/g, '$1$3')
            return Array.from(markup.matchAll(/<([a-zA-Z][a-zA-Z0-9]*)([^>]*)>/g), (match) => {
                return { name: match[1].toLowerCase(), attributes: parseAttributes(match[2]) }
            })
        }

        function getPolicy(html: string): Map<string, string[]> {
            const policies = getElements(html).filter(
                (element) => element.attributes.get('http-equiv') === 'Content-Security-Policy'
            )
            assert.strictEqual(policies.length, 1, 'the page should declare one Content-Security-Policy')

            const policy = new Map<string, string[]>()
            for (const directive of (policies[0].attributes.get('content') ?? '').split(';')) {
                const [name, ...sources] = directive.trim().split(/\s+/)
                if (name) {
                    policy.set(name, sources)
                }
            }
            return policy
        }

        function getScriptNonces(html: string): string[] {
            return getScripts(html)
                .map((script) => script.attributes.get('nonce'))
                .filter((nonce): nonce is string => nonce !== undefined)
        }

        function getStartupScriptNonce(html: string): string {
            const nonces = getScriptNonces(html)
            assert.strictEqual(nonces.length, 1, 'one script should carry a nonce')
            return nonces[0]
        }

        it('allows script files from the webview resource origin, and the startup script', async () => {
            const html = await generatePage()
            const nonce = getStartupScriptNonce(html)

            assert.deepStrictEqual(Array.from(getPolicy(html)), [
                ['default-src', [resourceOrigin, 'data:', 'blob:', "'unsafe-inline'"]],
                ['script-src', ["'self'", 'https://*.vscode-cdn.net', `'nonce-${nonce}'`]],
            ])
        })

        it('also allows script files from the developer server in developer mode', async () => {
            process.env.WEBPACK_DEVELOPER_SERVER = developerServer

            const html = await generatePage()
            const nonce = getStartupScriptNonce(html)

            assert.deepStrictEqual(Array.from(getPolicy(html)), [
                ['default-src', [developerServer, 'data:', 'blob:', "'unsafe-inline'"]],
                ['script-src', ["'self'", 'https://*.vscode-cdn.net', developerServer, `'nonce-${nonce}'`]],
            ])
            assert.strictEqual(
                provider.connectorAdapterPath,
                `${developerServer}/vue/src/amazonq/webview/ui/amazonq-ui-connector-adapter.js`
            )
        })

        it('uses a new nonce for each page', async () => {
            const nonces: string[] = []
            for (let i = 0; i < 20; i++) {
                nonces.push(getStartupScriptNonce(await generatePage()))
            }

            assert.strictEqual(new Set(nonces).size, nonces.length)
            for (const nonce of nonces) {
                assert.match(nonce, /^[A-Za-z0-9+/]+={0,2}$/)
                assert.strictEqual(Buffer.from(nonce, 'base64').length, 32)
            }
        })

        it('marks only the startup script with the nonce', async () => {
            const html = await generatePage()
            const nonce = getStartupScriptNonce(html)
            const [chatUiScript, connectorAdapterScript, startupScript, ...otherScripts] = getScripts(html)

            assert.strictEqual(otherScripts.length, 0)

            assert.strictEqual(chatUiScript.attributes.get('src'), provider.uiPath)
            assert.ok(chatUiScript.attributes.has('defer'))
            assert.ok(!chatUiScript.attributes.has('nonce'))
            assert.strictEqual(chatUiScript.body.trim(), '')

            assert.strictEqual(connectorAdapterScript.attributes.get('src'), provider.connectorAdapterPath)
            assert.ok(!connectorAdapterScript.attributes.has('defer'))
            assert.ok(!connectorAdapterScript.attributes.has('nonce'))
            assert.strictEqual(connectorAdapterScript.body.trim(), '')

            assert.ok(!startupScript.attributes.has('src'))
            assert.strictEqual(startupScript.attributes.get('nonce'), nonce)
            assert.strictEqual(
                html.split(nonce).length - 1,
                2,
                'the nonce should appear in the policy and on the script'
            )
        })

        it('has no event handler attributes', async () => {
            let html = await generatePage()
            // The nonce is random text, so keep it out of the attribute scan.
            for (const nonce of getScriptNonces(html)) {
                html = html.split(nonce).join('nonce-value')
            }

            const elements = getElements(html)

            assert.ok(elements.some((element) => element.name === 'script'))
            for (const element of elements) {
                const handlers = Array.from(element.attributes.keys()).filter((name) => name.startsWith('on'))
                assert.deepStrictEqual(handlers, [], `<${element.name}> should not declare an event handler attribute`)
            }
        })

        it('starts chat once when the Chat UI script loads', async () => {
            const page = await loadPage(await generatePage(), {
                chatUi: chatUiFile,
                connectorAdapter: connectorAdapterFile,
            })

            assert.strictEqual(page.window.chatStarts, 1)
            assert.deepStrictEqual(page.messages, [])
            assert.strictEqual(page.window.document.querySelectorAll('script[nonce]').length, 0)
        })

        it('starts chat once when the Chat UI script has run before the startup script', async () => {
            const html = await generatePage()
            const htmlWithoutDefer = html.replace(' defer></script>', '></script>')
            assert.notStrictEqual(htmlWithoutDefer, html)

            const page = await loadPage(htmlWithoutDefer, {
                chatUi: chatUiFile,
                connectorAdapter: connectorAdapterFile,
            })

            assert.strictEqual(page.window.chatStarts, 1)
            assert.deepStrictEqual(page.messages, [])
        })

        it('does not start chat and reports it when the Chat UI script does not load', async () => {
            const page = await loadPage(await generatePage(), { connectorAdapter: connectorAdapterFile })

            assert.strictEqual(page.window.chatStarts, undefined)
            assert.deepStrictEqual(page.messages, [{ command: loadReportCommand, params: { source: 'chatUiScript' } }])
        })

        it('does not start chat and reports it when the connector adapter script does not load', async () => {
            const page = await loadPage(await generatePage(), { chatUi: chatUiFile })

            assert.strictEqual(page.window.chatStarts, undefined)
            assert.deepStrictEqual(page.messages, [
                { command: loadReportCommand, params: { source: 'connectorAdapter' } },
            ])
        })

        it('does not start chat and reports it when the Chat UI script does not define the Chat UI', async () => {
            const page = await loadPage(await generatePage(), {
                chatUi: 'window.somethingElse = {}',
                connectorAdapter: connectorAdapterFile,
            })

            assert.strictEqual(page.window.chatStarts, undefined)
            assert.deepStrictEqual(page.messages, [
                { command: loadReportCommand, params: { source: 'chatUiNotDefined' } },
            ])
        })

        it('reports what the page policy does not allow, up to a limit', async () => {
            const html = await generatePage()
            const page = await loadPage(html, { chatUi: chatUiFile, connectorAdapter: connectorAdapterFile })

            for (let i = 0; i < 12; i++) {
                const event = new page.window.Event('securitypolicyviolation')
                Object.assign(event, {
                    violatedDirective: 'img-src',
                    blockedURI: `https://example.com/${i}/${'a'.repeat(300)}?name=value#part`,
                    originalPolicy: `script-src 'nonce-${getStartupScriptNonce(html)}'`,
                    sample: 'sample text',
                })
                page.window.document.dispatchEvent(event)
            }

            assert.strictEqual(page.messages.length, 10)
            assert.deepStrictEqual(page.messages[0], {
                command: loadReportCommand,
                params: {
                    source: 'policy',
                    directive: 'img-src',
                    blockedUri: `https://example.com/0/${'a'.repeat(178)}`,
                },
            })
            assert.ok(!JSON.stringify(page.messages).includes(getStartupScriptNonce(html)))
            assert.strictEqual(page.window.chatStarts, 1)
        })

        it('closes the tabs and opens a new one on the reload message', async () => {
            const page = await loadPage(await generatePage(), {
                chatUi: chatUiFile,
                connectorAdapter: connectorAdapterFile,
            })
            const document = page.window.document
            document.body.insertAdjacentHTML(
                'beforeend',
                '<div class="mynah-nav-tabs-wrapper"><button class="mynah-button"></button></div>'
            )
            let newTabClicks = 0
            document.querySelector('.mynah-nav-tabs-wrapper > button')?.addEventListener('click', () => newTabClicks++)

            page.window.dispatchEvent(new page.window.MessageEvent('message', { data: { command: 'reload' } }))

            assert.deepStrictEqual(Array.from(page.window.removedTabs), ['tab-1 last-event', 'tab-2 last-event'])
            assert.strictEqual(newTabClicks, 1)
            assert.strictEqual(page.window.chatStarts, 1)
        })

        it('logs the reports the page sends', async () => {
            await generatePage()
            const logged = (level: 'error' | 'warn') =>
                getTestLogger()
                    .getLoggedEntries(level)
                    .filter((entry): entry is string => typeof entry === 'string')
                    .filter((entry) => entry.includes('Amazon Q chat page: '))

            sendToExtension({ command: 'aws/chat/ready' })
            assert.deepStrictEqual([logged('error'), logged('warn')], [[], []])

            sendToExtension({ command: loadReportCommand, params: { source: 'chatUiScript' } })
            const errors = logged('error')
            assert.strictEqual(errors.length, 1)
            assert.ok(errors[0].includes('the Chat UI script did not load'))
            assert.ok(errors[0].includes(`Chat UI script: ${provider.uiPath}`))
            assert.ok(errors[0].includes(`connector adapter script: ${provider.connectorAdapterPath}`))
            assert.ok(errors[0].includes(`script sources: ${cspSource}`))

            sendToExtension({
                command: loadReportCommand,
                params: { source: 'policy', directive: 'script-src-attr', blockedUri: 'inline' },
            })
            const warnings = logged('warn')
            assert.strictEqual(warnings.length, 1)
            assert.ok(warnings[0].includes('the page policy did not allow "inline" (script-src-attr)'))
        })

        describe('describeChatPageLoadReport', () => {
            it('describes the script files that did not load', () => {
                assert.deepStrictEqual(
                    describeChatPageLoadReport({ command: loadReportCommand, params: { source: 'chatUiScript' } }),
                    { level: 'error', text: 'the Chat UI script did not load' }
                )
                assert.deepStrictEqual(
                    describeChatPageLoadReport({ command: loadReportCommand, params: { source: 'connectorAdapter' } }),
                    { level: 'error', text: 'the connector adapter script did not load' }
                )
                assert.deepStrictEqual(
                    describeChatPageLoadReport({ command: loadReportCommand, params: { source: 'chatUiNotDefined' } }),
                    { level: 'error', text: 'the Chat UI script loaded without defining the Chat UI' }
                )
            })

            it('shortens the reported values and keeps printable characters only', () => {
                const report = describeChatPageLoadReport({
                    command: loadReportCommand,
                    params: {
                        source: 'policy',
                        directive: 'script-src-elem\nsecond line',
                        blockedUri: `https://example.com/${'a'.repeat(300)}?query=value#fragment`,
                    },
                })

                assert.deepStrictEqual(report, {
                    level: 'warn',
                    text: `the page policy did not allow "https://example.com/${'a'.repeat(180)}" (script-src-elem?second line)`,
                })
            })

            it('leaves out the query and fragment of a reported address', () => {
                assert.deepStrictEqual(
                    describeChatPageLoadReport({
                        command: loadReportCommand,
                        params: {
                            source: 'policy',
                            directive: 'script-src-elem',
                            blockedUri: 'https://example.com/file.js?name=value#part',
                        },
                    }),
                    {
                        level: 'warn',
                        text: 'the page policy did not allow "https://example.com/file.js" (script-src-elem)',
                    }
                )
            })

            it('leaves out reported values that are not text', () => {
                assert.deepStrictEqual(
                    describeChatPageLoadReport({
                        command: loadReportCommand,
                        params: { source: 'policy', directive: { text: 'script-src' }, blockedUri: 42 },
                    }),
                    { level: 'warn', text: 'the page policy did not allow "" ()' }
                )
            })

            it('ignores other messages', () => {
                for (const message of [
                    undefined,
                    'text',
                    {},
                    { command: 'aws/chat/ready' },
                    { command: loadReportCommand },
                    { command: loadReportCommand, params: { source: 'other' } },
                ]) {
                    assert.strictEqual(describeChatPageLoadReport(message), undefined)
                }
            })
        })
    })
})
