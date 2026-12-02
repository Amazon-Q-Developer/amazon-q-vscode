/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert'
import * as path from 'path'
import * as sinon from 'sinon'
import * as vm from 'vm'
import { Uri, WebviewView } from 'vscode'
import { BaseLanguageClient } from 'vscode-languageclient'
import { AuthUtil } from 'aws-core-vscode/codewhisperer'
import { featureConfig } from 'aws-core-vscode/amazonq'
import { AmazonQPromptSettings, globals } from 'aws-core-vscode/shared'
import { AmazonQChatViewProvider } from '../../../../../src/lsp/chat/webviewProvider'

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
        const content = await (provider as any).getWebviewContent()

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
        const content = await (provider as any).getWebviewContent()

        sinon.assert.match(content, 'disclaimerAcknowledged: true')
        sinon.assert.match(content, 'pairProgrammingAcknowledged: false')
        sinon.assert.match(content, 'deprecationNoticeAcknowledged: true')
    })

    describe('page scripts', () => {
        const resourceOrigin = 'https://file+.vscode-resource.vscode-cdn.net'
        const cspSource = "'self' https://*.vscode-cdn.net"
        const developerServer = 'http://localhost:8080'

        interface PageElement {
            name: string
            attributes: Map<string, string>
        }

        interface PageScript extends PageElement {
            body: string
        }

        let developerServerSetting: string | undefined
        let provider: AmazonQChatViewProvider

        beforeEach(() => {
            developerServerSetting = process.env.WEBPACK_DEVELOPER_SERVER
            delete process.env.WEBPACK_DEVELOPER_SERVER
            sandbox.replaceGetter(AmazonQPromptSettings, 'instance', () => {
                return {
                    isPromptEnabled: sandbox.stub().returns(false),
                } as unknown as AmazonQPromptSettings
            })
        })

        afterEach(() => {
            if (developerServerSetting === undefined) {
                delete process.env.WEBPACK_DEVELOPER_SERVER
            } else {
                process.env.WEBPACK_DEVELOPER_SERVER = developerServerSetting
            }
        })

        async function generatePage(): Promise<string> {
            const webviewView = {
                webview: {
                    options: {},
                    html: '',
                    cspSource,
                    asWebviewUri: (uri: Uri) => Uri.parse(`${resourceOrigin}/${path.posix.basename(uri.path)}`),
                },
            } as unknown as WebviewView

            provider = new AmazonQChatViewProvider('/lsp/clients/amazonq-ui.js', {} as BaseLanguageClient)
            await provider.resolveWebviewView(webviewView, {} as any, {} as any)

            return webviewView.webview.html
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

        it('allows scripts from the webview resource origin and the startup script', async () => {
            const html = await generatePage()
            const nonce = getStartupScriptNonce(html)

            assert.deepStrictEqual(Array.from(getPolicy(html)), [
                ['default-src', [resourceOrigin, 'data:', 'blob:', "'unsafe-inline'"]],
                ['script-src', [resourceOrigin, "'self'", 'https://*.vscode-cdn.net', `'nonce-${nonce}'`]],
            ])
        })

        it('allows scripts from the developer server in developer mode', async () => {
            process.env.WEBPACK_DEVELOPER_SERVER = developerServer

            const html = await generatePage()
            const nonce = getStartupScriptNonce(html)

            assert.deepStrictEqual(Array.from(getPolicy(html)), [
                ['default-src', [developerServer, 'data:', 'blob:', "'unsafe-inline'"]],
                ['script-src', [developerServer, "'self'", 'https://*.vscode-cdn.net', `'nonce-${nonce}'`]],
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

        it('starts chat when the Chat UI script loads', async () => {
            const scripts = getScripts(await generatePage())
            const chatUiScript = scripts.find((script) => script.attributes.get('src') === provider.uiPath)
            const startupScript = scripts.find((script) => !script.attributes.has('src'))
            assert.ok(chatUiScript)
            assert.ok(startupScript)

            const chatUiScriptListeners = new Map<string, (() => void)[]>()
            const dispatchToChatUiScript = (type: string) => {
                for (const listener of chatUiScriptListeners.get(type) ?? []) {
                    listener()
                }
            }
            const removeAttribute = sinon.stub()
            const acquireVsCodeApi = sinon.stub().returns({ postMessage: () => {} })
            const createChat = sinon.stub().returns({})

            vm.runInNewContext(startupScript.body, {
                acquireVsCodeApi,
                HybridChatAdapter: class {
                    initialQuickActions = [{}]
                },
                amazonQChat: { createChat },
                document: {
                    currentScript: { removeAttribute },
                    getElementById: (id: string) => {
                        if (id !== chatUiScript.attributes.get('id')) {
                            return undefined
                        }
                        return {
                            addEventListener: (type: string, listener: () => void) => {
                                chatUiScriptListeners.set(type, [...(chatUiScriptListeners.get(type) ?? []), listener])
                            },
                        }
                    },
                },
                window: { addEventListener: () => {} },
            })

            sinon.assert.notCalled(createChat)

            dispatchToChatUiScript('error')
            sinon.assert.notCalled(createChat)

            dispatchToChatUiScript('load')
            sinon.assert.calledOnce(acquireVsCodeApi)
            sinon.assert.calledOnce(createChat)
            sinon.assert.calledOnceWithExactly(removeAttribute, 'nonce')
        })
    })
})
