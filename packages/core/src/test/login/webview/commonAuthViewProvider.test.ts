/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert'
import * as sinon from 'sinon'
import { CancellationToken, Uri, Webview, WebviewView, WebviewViewResolveContext } from 'vscode'
import { CommonAuthViewProvider } from '../../../login/webview/commonAuthViewProvider'
import { FakeExtensionContext } from '../../fakeExtensionContext'

describe('CommonAuthViewProvider', function () {
    const cspSource = 'https://*.vscode-cdn.net'
    let sandbox: sinon.SinonSandbox
    let provider: CommonAuthViewProvider
    let developerServer: string | undefined

    beforeEach(async function () {
        sandbox = sinon.createSandbox()
        developerServer = process.env.WEBPACK_DEVELOPER_SERVER
        delete process.env.WEBPACK_DEVELOPER_SERVER
        provider = new CommonAuthViewProvider(await FakeExtensionContext.create(), 'amazonq')
        sandbox.stub(provider.webView!, 'setup').resolves()
    })

    afterEach(function () {
        sandbox.restore()
        if (developerServer === undefined) {
            delete process.env.WEBPACK_DEVELOPER_SERVER
        } else {
            process.env.WEBPACK_DEVELOPER_SERVER = developerServer
        }
    })

    async function resolveView(): Promise<Webview> {
        const webview = { cspSource, options: {}, html: '', asWebviewUri: (uri: Uri) => uri } as unknown as Webview
        const view = {
            visible: false,
            webview,
            onDidChangeVisibility: () => ({ dispose: () => {} }),
        } as unknown as WebviewView
        await provider.resolveWebviewView(view, {} as WebviewViewResolveContext, {} as CancellationToken)
        return webview
    }

    function getPolicy(html: string): string {
        const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(html)?.[1]
        assert.ok(policy, 'page has a Content-Security-Policy')
        return policy
    }

    function getScripts(html: string): { src?: string; nonce?: string }[] {
        return [...html.matchAll(/<script([^>]*)>/gi)].map((match) => ({
            src: /\ssrc="([^"]*)"/.exec(match[1])?.[1],
            nonce: /\snonce="([^"]*)"/.exec(match[1])?.[1],
        }))
    }

    it('enables scripts without command links', async function () {
        const webview = await resolveView()

        assert.strictEqual(webview.options.enableScripts, true)
        assert.strictEqual(webview.options.enableCommandUris, undefined)
        assert.strictEqual(webview.options.localResourceRoots?.length, 2)
    })

    it('allows script files from the webview resource origin and the page script by its nonce', async function () {
        const html = (await resolveView()).html
        const policy = getPolicy(html)
        const scripts = getScripts(html)

        assert.strictEqual(scripts.length, 3)
        const inline = scripts.filter((script) => script.src === undefined)
        assert.strictEqual(inline.length, 1)
        assert.ok(inline[0].nonce)
        assert.ok(policy.startsWith(`default-src 'none'; connect-src 'none';`))
        assert.ok(policy.includes(`script-src ${cspSource} 'nonce-${inline[0].nonce}';`))
        assert.ok(policy.includes(`style-src ${cspSource} 'unsafe-inline';`))
        assert.ok(policy.includes(`img-src ${cspSource} https: data:;`))
        assert.ok(scripts.some((script) => script.src?.endsWith('/dist/libs/vue.min.js')))
        assert.ok(scripts.some((script) => script.src?.endsWith('/dist/vue/src/login/webview/vue/amazonq/index.js')))
        assert.notStrictEqual(getScripts((await resolveView()).html).find((s) => !s.src)?.nonce, inline[0].nonce)
    })

    it('allows the developer server in developer mode', async function () {
        process.env.WEBPACK_DEVELOPER_SERVER = 'http://localhost:8080'

        const html = (await resolveView()).html
        const policy = getPolicy(html)
        const nonce = getScripts(html).find((script) => !script.src)?.nonce

        assert.ok(policy.includes(`connect-src 'self' http://localhost:8080/ ws:;`))
        assert.ok(policy.includes(`script-src ${cspSource} http://localhost:8080/ 'nonce-${nonce}';`))
        assert.ok(policy.includes(`style-src ${cspSource} http://localhost:8080/ 'unsafe-inline';`))
        assert.ok(
            getScripts(html).some(
                (script) => script.src === 'http://localhost:8080/vue/src/login/webview/vue/amazonq/index.js'
            )
        )
    })
})
