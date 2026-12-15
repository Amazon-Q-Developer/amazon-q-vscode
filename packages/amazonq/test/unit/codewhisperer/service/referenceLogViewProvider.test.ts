/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'assert'
import * as sinon from 'sinon'
import { JSDOM } from 'jsdom'
import { Uri, Webview } from 'vscode'
import { createMockTextEditor, resetCodeWhispererGlobalVariables } from 'aws-core-vscode/test'
import { ReferenceLogViewProvider, LicenseUtil, AuthUtil } from 'aws-core-vscode/codewhisperer'
import { referenceLogText } from 'aws-core-vscode/amazonq'
describe('referenceLogViewProvider', function () {
    beforeEach(async function () {
        await resetCodeWhispererGlobalVariables()
    })

    afterEach(function () {
        sinon.restore()
    })
    describe('getReferenceLog', async function () {
        it('Should return expected reference log string with link to license if there is no url', function () {
            const currentTime = new Date()
            const currentTimeString = currentTime.toLocaleString()
            currentTime.setSeconds(currentTime.getSeconds() + 1)
            const nextTimeString = currentTime.toLocaleString()
            const mockEditor = createMockTextEditor()
            const recommendation = `def two_sum(nums, target):`
            const fakeReferences = [
                {
                    message: '',
                    licenseName: 'MIT',
                    repository: 'TEST_REPO',
                    recommendationContentSpan: {
                        start: 0,
                        end: 10,
                    },
                },
            ]
            const actual = ReferenceLogViewProvider.getReferenceLog(recommendation, fakeReferences, mockEditor)
            const actualTime = actual.substring(1, actual.indexOf(']'))
            assert.ok(actualTime === currentTimeString || actualTime === nextTimeString)
            assert.ok(actual.includes('MIT'))
            assert.ok(actual.includes('def two_su'))
            assert.ok(actual.includes(LicenseUtil.getLicenseHtml('MIT')))
        })

        it('Should return expected reference log string with link to the repo url if present', function () {
            const currentTime = new Date()
            const currentTimeString = currentTime.toLocaleString()
            currentTime.setSeconds(currentTime.getSeconds() + 1)
            const nextTimeString = currentTime.toLocaleString()
            const mockEditor = createMockTextEditor()
            const recommendation = `def two_sum(nums, target):`
            const mockUrl = 'https://www.amazon.com'
            const fakeReferences = [
                {
                    message: '',
                    licenseName: 'MIT',
                    repository: 'TEST_REPO',
                    url: mockUrl,
                    recommendationContentSpan: {
                        start: 0,
                        end: 10,
                    },
                },
            ]
            const actual = ReferenceLogViewProvider.getReferenceLog(recommendation, fakeReferences, mockEditor)
            const actualTime = actual.substring(1, actual.indexOf(']'))
            assert.ok(actualTime === currentTimeString || actualTime === nextTimeString)
            assert.ok(actual.includes('MIT'))
            assert.ok(actual.includes('def two_su'))
            assert.match(actual, /https:\/\/www\.amazon\.com/)
            assert.ok(!actual.includes(LicenseUtil.getLicenseHtml('MIT')))
        })
    })

    it('accepts references from CW and language server', async function () {
        const cwReference = {
            licenseName: 'MIT',
            repository: 'TEST_REPO',
            url: 'https://cw.com',
            recommendationContentSpan: {
                start: 0,
                end: 10,
            },
        }

        const flareReference = {
            referenceName: 'test reference',
            referenceUrl: 'https://flare.com',
            licenseName: 'apache',
            position: {
                startCharacter: 0,
                endCharacter: 10,
            },
        }

        const actual = ReferenceLogViewProvider.getReferenceLog(
            '',
            [cwReference, flareReference],
            createMockTextEditor()
        )

        assert.ok(actual.includes('MIT'))
        assert.ok(actual.includes('apache'))
        assert.ok(actual.includes('TEST_REPO'))
        assert.ok(actual.includes('test reference'))
        assert.match(actual, /<a href="https:\/\/flare\.com">test reference<\/a>/)
        assert.match(actual, /<a href="https:\/\/cw\.com">TEST_REPO<\/a>/)
    })

    it('shows markup in the file path, code, license and repository as text', function () {
        const reference = {
            licenseName: '<i>license</i>',
            repository: '<b>repository</b>',
            url: 'https://example.com/"><b>link</b>',
            recommendationContentSpan: { start: 0, end: 20 },
        }
        const mockEditor = createMockTextEditor(undefined, '<b>file</b>.py')

        const actual = ReferenceLogViewProvider.getReferenceLog('<script>run()</script>', [reference], mockEditor)

        assert.ok(actual.includes('<code>&lt;script&gt;run()&lt;/scrip</code>'))
        assert.ok(actual.includes('<b><i>&lt;i&gt;license&lt;/i&gt;</i></b>'))
        assert.ok(
            actual.includes(
                '<a href="https://example.com/&quot;&gt;&lt;b&gt;link&lt;/b&gt;">&lt;b&gt;repository&lt;/b&gt;</a>'
            )
        )
        assert.ok(actual.includes('Added to /&lt;b&gt;file&lt;/b&gt;.py'))
        assert.ok(!actual.includes('<script'))
        assert.ok(!actual.includes('<b>file'))
    })

    it('shows markup in the license name as text when the reference has no url', function () {
        const reference = {
            licenseName: '<img src=x>',
            repository: '<b>repository</b>',
            recommendationContentSpan: { start: 0, end: 10 },
        }

        const actual = ReferenceLogViewProvider.getReferenceLog('def two_sum', [reference], createMockTextEditor())

        assert.ok(actual.includes('&lt;img src=x&gt;'))
        assert.ok(actual.includes('from repository &lt;b&gt;repository&lt;/b&gt;'))
        assert.ok(!actual.includes('<img'))
    })

    it('shows the repository name without a link when the url is not an http or https link', function () {
        for (const url of ['javascript:run()', 'cw.com', 'command:aws.amazonq.configure']) {
            const reference = {
                licenseName: 'MIT',
                repository: 'TEST_REPO',
                url,
                recommendationContentSpan: { start: 0, end: 10 },
            }

            const actual = ReferenceLogViewProvider.getReferenceLog('def two_sum', [reference], createMockTextEditor())

            assert.ok(actual.includes('from repository TEST_REPO.'), url)
            assert.ok(!actual.includes('<a '), url)
            assert.ok(!actual.includes(url), url)
        }
    })

    it('links a repository url that has surrounding spaces', function () {
        const reference = {
            licenseName: 'MIT',
            repository: 'TEST_REPO',
            url: ' https://cw.com ',
            recommendationContentSpan: { start: 0, end: 10 },
        }

        const actual = ReferenceLogViewProvider.getReferenceLog('def two_sum', [reference], createMockTextEditor())

        assert.ok(actual.includes('<a href="https://cw.com">TEST_REPO</a>'))
    })

    describe('reference log page', function () {
        const cspSource = 'https://*.vscode-cdn.net'

        beforeEach(function () {
            sinon.stub(AuthUtil.instance, 'isEnterpriseSsoInUse').returns(false)
        })

        function getPage(entries: string[]): { html: string; dom: JSDOM; messages: unknown[] } {
            const provider = new ReferenceLogViewProvider()
            for (const entry of entries) {
                provider.addReferenceLog(entry)
            }
            const webview = { cspSource, asWebviewUri: (uri: Uri) => uri } as unknown as Webview
            const html: string = (provider as any).getHtml(webview, true)
            const messages: unknown[] = []
            const dom = new JSDOM(html, {
                runScripts: 'dangerously',
                beforeParse: (window) => {
                    ;(window as any).acquireVsCodeApi = () => ({ postMessage: (m: unknown) => messages.push(m) })
                },
            })
            return { html, dom, messages }
        }

        it('opens Amazon Q settings from the settings link', function () {
            const { html, dom, messages } = getPage([])

            assert.ok(!/\son\w+=/.test(html))
            const link = dom.window.document.querySelector('a[href="#"]')
            assert.ok(link)
            assert.strictEqual(link.textContent, 'Amazon Q: Settings')
            link.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
            assert.deepStrictEqual(messages, ['aws.explorer.focus'])
        })

        it('allows only its own script', function () {
            const { html, dom } = getPage([])

            const policy = dom.window.document
                .querySelector('meta[http-equiv="Content-Security-Policy"]')
                ?.getAttribute('content')
            const scripts = dom.window.document.querySelectorAll('script')
            assert.strictEqual(scripts.length, 1)
            const nonce = scripts[0].getAttribute('nonce')
            assert.ok(nonce)
            assert.ok(policy?.includes("default-src 'none'"))
            assert.ok(policy?.includes(`script-src 'nonce-${nonce}';`))
            assert.ok(policy?.includes(`style-src ${cspSource} 'unsafe-inline'`))
            assert.notStrictEqual(nonce, getPage([]).dom.window.document.querySelector('script')?.getAttribute('nonce'))
            assert.ok(html.includes(`<link rel="stylesheet"`))
        })

        it('shows logged code that contains markup as text', function () {
            const recommendation = '<img src=x onerror="run()"><script>run()</script>'
            const entry = ReferenceLogViewProvider.getReferenceLog(
                recommendation,
                [
                    {
                        licenseName: 'MIT',
                        repository: 'TEST_REPO',
                        recommendationContentSpan: { start: 0, end: recommendation.length },
                    },
                ],
                createMockTextEditor()
            )
            const { dom } = getPage([entry])

            const code = dom.window.document.querySelector('code')
            assert.strictEqual(code?.textContent, recommendation)
            assert.strictEqual(dom.window.document.querySelectorAll('img').length, 0)
            assert.strictEqual(dom.window.document.querySelectorAll('script').length, 1)
        })
    })

    describe('referenceLogText', function () {
        it('links the license and repository', function () {
            const actual = referenceLogText({ licenseName: 'MIT', repository: 'TEST_REPO', url: 'https://cw.com' })

            assert.ok(
                actual.includes(
                    `under <a href="${LicenseUtil.getLicenseHtml('MIT')}" target="_blank">MIT</a> license from repository <a href="https://cw.com" target="_blank">TEST_REPO</a>.`
                )
            )
        })

        it('shows markup in the license and repository as text', function () {
            const actual = referenceLogText({
                licenseName: '<i>license</i>',
                repository: '<b>repository</b>',
                url: 'https://cw.com/" onmouseover="run()',
            })

            assert.ok(actual.includes('target="_blank">&lt;i&gt;license&lt;/i&gt;</a>'))
            assert.ok(
                actual.includes(
                    '<a href="https://cw.com/&quot; onmouseover=&quot;run()" target="_blank">&lt;b&gt;repository&lt;/b&gt;</a>'
                )
            )
        })

        it('links a repository url that has surrounding spaces', function () {
            const actual = referenceLogText({ licenseName: 'MIT', repository: 'TEST_REPO', url: ' https://cw.com ' })

            assert.ok(actual.includes('<a href="https://cw.com" target="_blank">TEST_REPO</a>'))
        })

        it('shows the repository name without a link when the url is not an http or https link', function () {
            const actual = referenceLogText({ licenseName: 'MIT', repository: 'TEST_REPO', url: 'javascript:run()' })

            assert.ok(actual.includes('from repository TEST_REPO.'))
            assert.ok(!actual.includes('javascript:'))
        })
    })
})
