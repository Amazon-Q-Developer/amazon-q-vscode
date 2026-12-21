/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert'
import * as sinon from 'sinon'
import * as vscode from 'vscode'
import {
    applySecurityFix,
    AuthUtil,
    connectWithCustomization,
    diagnosticsProvider,
    SecurityIssueProvider,
} from 'aws-core-vscode/codewhisperer'
import {
    assertTelemetry,
    createCodeScanIssue,
    createMockDocument,
    customizationUtil,
    getTestWindow,
    MockDocument,
    resetCodeWhispererGlobalVariables,
    ssoConnection,
    testCommand,
    TestFolder,
} from 'aws-core-vscode/test'
import { cancel, Command, env, globals, randomUUID } from 'aws-core-vscode/shared'

describe('connectWithCustomization', function () {
    const startUrl = 'https://example.awsapps.com/start'
    const region = 'us-east-1'
    const signIn = 'Sign in'
    let targetCommand: Command<any> & vscode.Disposable
    let connect: sinon.SinonStub
    let isAutomation: sinon.SinonStub
    let activeConnection: sinon.SinonStub
    let restore: sinon.SinonStub

    beforeEach(async function () {
        await resetCodeWhispererGlobalVariables()
        isAutomation = sinon.stub(env, 'isAutomation').returns(false)
        connect = sinon.stub(AuthUtil.instance, 'connectToEnterpriseSso').resolves()
        activeConnection = sinon.stub(AuthUtil.instance, 'conn').value(undefined)
        restore = sinon.stub(AuthUtil.instance, 'restore').resolves()
        targetCommand = testCommand(connectWithCustomization)
    })

    afterEach(function () {
        targetCommand.dispose()
        sinon.restore()
    })

    it('confirms the exact target identity provider before connecting', async function () {
        getTestWindow().onDidShowMessage((message) => {
            assert.ok(!message.message.includes('replaces'))
            assert.ok(message.message.includes('Host: example.awsapps.com'))
            assert.ok(message.message.includes('Region: us-east-1'))
            assert.ok(message.message.includes(`URL: ${startUrl}`))
            message.selectItem(signIn)
        })

        await targetCommand.execute('test', startUrl, region)

        assert.ok(connect.calledOnceWith(startUrl, region))
        assert.ok(restore.calledOnce)
    })

    it('warns when connecting will replace the current connection', async function () {
        activeConnection.value(ssoConnection)
        getTestWindow().onDidShowMessage((message) => {
            assert.ok(message.message.includes('replaces your current Amazon Q connection'))
            message.selectItem(signIn)
        })

        await targetCommand.execute('test', startUrl, region)

        assert.ok(connect.calledOnceWith(startUrl, region))
    })

    it('does not warn about replacement when reconnecting to the current identity provider', async function () {
        activeConnection.value({ ...ssoConnection, startUrl: `${startUrl}/` })
        getTestWindow().onDidShowMessage((message) => {
            assert.ok(!message.message.includes('replaces'))
            message.selectItem(signIn)
        })

        await targetCommand.execute('test', startUrl, region)

        assert.ok(connect.calledOnceWith(startUrl, region))
    })

    it('connects without a confirmation dialog in an automated production extension host', async function () {
        isAutomation.returns(true)
        sinon.stub(globals.context, 'extensionMode').value(vscode.ExtensionMode.Production)

        await targetCommand.execute('test', startUrl, region)

        assert.ok(connect.calledOnceWith(startUrl, region))
        assert.ok(restore.notCalled)
        assert.deepStrictEqual(getTestWindow().shownMessages, [])
    })

    it('accepts null arguments as omitted and prompts interactively', async function () {
        let prompted = false
        const nullArgument = JSON.parse('null')
        getTestWindow().onDidShowInputBox((input) => {
            prompted = true
            input.hide()
        })

        await targetCommand.execute('test', nullArgument, nullArgument)

        assert.ok(prompted)
        assert.ok(connect.notCalled)
    })

    it('accepts a well-formed region not present in endpoint metadata', async function () {
        const futureRegion = 'ap-southeast-10'
        isAutomation.returns(true)

        await targetCommand.execute('test', startUrl, futureRegion)

        assert.ok(connect.calledOnceWith(startUrl, futureRegion))
    })

    it('normalizes the region before connecting', async function () {
        getTestWindow().onDidShowMessage((message) => message.selectItem(signIn))

        await targetCommand.execute('test', startUrl, region.toUpperCase())

        assert.ok(connect.calledOnceWith(startUrl, region))
    })

    it('selects a customization after connecting', async function () {
        const customizationArn = 'arn:aws:codewhisperer:us-east-1:123456789012:customization/example'
        const customization = { arn: customizationArn, name: 'example', description: 'example' }
        sinon.stub(customizationUtil, 'getPersistedCustomizations').returns([customization])
        const selectCustomization = sinon.stub(customizationUtil, 'selectCustomization').resolves()
        getTestWindow().onDidShowMessage((message) => message.selectItem(signIn))

        await targetCommand.execute('test', startUrl, region, customizationArn)

        assert.ok(connect.calledOnceWith(startUrl, region))
        assert.ok(selectCustomization.calledOnceWith(customization))
    })

    it('does not connect when the user cancels', async function () {
        getTestWindow().onDidShowMessage((message) => message.selectItem(cancel))

        await targetCommand.execute('test', startUrl, region)

        assert.ok(connect.notCalled)
    })

    it('accepts a custom redirect start URL', async function () {
        const customStartUrl = 'https://login.example.invalid/custom/start'
        isAutomation.returns(true)

        await targetCommand.execute('test', customStartUrl, region)

        assert.ok(connect.calledOnceWith(customStartUrl, region))
    })

    it('shows and stores the same validated URL', async function () {
        const copiedStartUrl = 'https://EXAMPLE.awsapps.com/start/#/'
        getTestWindow().onDidShowMessage((message) => {
            assert.ok(message.message.includes(`URL: ${copiedStartUrl}`))
            message.selectItem(signIn)
        })

        await targetCommand.execute('test', copiedStartUrl, region)

        assert.ok(connect.calledOnceWith(copiedStartUrl, region))
    })

    it('accepts an uppercase access portal path', async function () {
        const uppercasePath = 'https://example.awsapps.com/START'
        isAutomation.returns(true)

        await targetCommand.execute('test', uppercasePath, region)

        assert.ok(connect.calledOnceWith(uppercasePath, region))
    })

    it('rejects an unsafe start URL', async function () {
        const errorMessage = getTestWindow().waitForMessage(/must not include user information/)
        await Promise.all([
            errorMessage.then((message) => message.close()),
            targetCommand.execute('test', 'https://user@example.invalid/start', region),
        ])

        assert.ok(connect.notCalled)
    })

    it('rejects a hostname with a trailing dot', async function () {
        const errorMessage = getTestWindow().waitForMessage(/must not end with a dot/)
        await Promise.all([
            errorMessage.then((message) => message.close()),
            targetCommand.execute('test', 'https://example.awsapps.com./unexpected', region),
        ])

        assert.ok(connect.notCalled)
    })

    it('rejects non-null non-string connection arguments', async function () {
        const errorMessage = getTestWindow().waitForMessage(/startUrl and region must be strings/)
        await Promise.all([
            errorMessage.then((message) => message.close()),
            targetCommand.execute('test', 123 as any, region),
        ])

        assert.ok(connect.notCalled)
    })

    it('rejects a malformed region', async function () {
        const errorMessage = getTestWindow().waitForMessage(/Invalid SSO region/)
        await Promise.all([
            errorMessage.then((message) => message.close()),
            targetCommand.execute('test', startUrl, 'evil.com/#'),
        ])

        assert.ok(connect.notCalled)
    })
})

describe('applySecurityFix', function () {
    let sandbox: sinon.SinonSandbox
    let targetCommand: Command<any> & vscode.Disposable
    let openTextDocumentMock: sinon.SinonStub
    let applyEditMock: sinon.SinonStub
    let removeDiagnosticMock: sinon.SinonStub
    let removeIssueMock: sinon.SinonStub
    let showTextDocumentMock: sinon.SinonStub
    let codeScanIssue: ReturnType<typeof createCodeScanIssue>

    beforeEach(function () {
        sandbox = sinon.createSandbox()
        openTextDocumentMock = sinon.stub()
        applyEditMock = sinon.stub()
        removeDiagnosticMock = sinon.stub()
        removeIssueMock = sinon.stub()
        showTextDocumentMock = sinon.stub()
        codeScanIssue = createCodeScanIssue({ findingId: randomUUID() })
    })

    afterEach(function () {
        targetCommand?.dispose()
        sandbox.restore()
    })

    describe('applies suggested fixes', function () {
        const twentyLines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
        let documentMock: MockDocument
        let edits: { range: vscode.Range; text: string }[]

        function setUp(content: string) {
            documentMock = createMockDocument(content, 'sample.py')
            openTextDocumentMock.resolves(documentMock)
            sandbox.stub(vscode.workspace, 'openTextDocument').value(openTextDocumentMock)
            edits = []
            sandbox
                .stub(vscode.WorkspaceEdit.prototype, 'replace')
                .value((_uri: vscode.Uri, range: vscode.Range, text: string) => edits.push({ range, text }))
            applyEditMock.resolves(true)
            sandbox.stub(vscode.workspace, 'applyEdit').value(applyEditMock)
            sandbox.stub(diagnosticsProvider, 'removeDiagnostic').value(removeDiagnosticMock)
            sandbox.stub(SecurityIssueProvider.instance, 'removeIssue').value(removeIssueMock)
            sandbox.stub(vscode.window, 'showTextDocument').value(showTextDocumentMock)
            targetCommand = testCommand(applySecurityFix)
        }

        /** The document text after the captured edits. */
        function writtenText(): string {
            let text = documentMock.getText()
            const sorted = [...edits].sort(
                (a, b) => documentMock.offsetAt(b.range.start) - documentMock.offsetAt(a.range.start)
            )
            for (const edit of sorted) {
                text =
                    text.slice(0, documentMock.offsetAt(edit.range.start)) +
                    edit.text +
                    text.slice(documentMock.offsetAt(edit.range.end))
            }
            return text
        }

        for (const offset of [-4, -3, -2, -1, 1, 2, 3, 4]) {
            it(`applies a fix whose hunk header is off by ${offset} lines`, async function () {
                setUp(twentyLines)
                const start = 7 + offset
                codeScanIssue.suggestedFixes = [
                    {
                        description: 'fix',
                        code:
                            `--- buggyCode\n+++ fixCode\n@@ -${start},7 +${start},8 @@\n` +
                            ' line 7\n line 8\n line 9\n-line 10\n+import os\n+LINE 10\n line 11\n line 12\n line 13',
                    },
                ]
                await targetCommand.execute(codeScanIssue, 'sample.py', 'webview')
                assert.strictEqual(writtenText(), twentyLines.replace('line 10\n', 'import os\nLINE 10\n'))
            })
        }

        it('applies every hunk of a fix with two hunks', async function () {
            setUp(twentyLines)
            codeScanIssue.suggestedFixes = [
                {
                    description: 'fix',
                    code:
                        '--- buggyCode\n+++ fixCode\n' +
                        '@@ -4,3 +4,3 @@\n line 4\n-line 5\n+LINE 5\n line 6\n' +
                        '@@ -15,3 +15,4 @@\n line 15\n-line 16\n+LINE 16\n+line 16b\n line 17',
                },
            ]
            await targetCommand.execute(codeScanIssue, 'sample.py', 'webview')
            assert.strictEqual(edits.length, 2)
            assert.strictEqual(
                writtenText(),
                twentyLines.replace('line 5\n', 'LINE 5\n').replace('line 16\n', 'LINE 16\nline 16b\n')
            )
        })

        it('applies a fix with a hunk header that has no line counts', async function () {
            setUp(twentyLines)
            codeScanIssue.suggestedFixes = [
                { description: 'fix', code: '--- buggyCode\n+++ fixCode\n@@ -10 +10 @@\n-line 10\n+LINE 10' },
            ]
            await targetCommand.execute(codeScanIssue, 'sample.py', 'webview')
            assert.strictEqual(writtenText(), twentyLines.replace('line 10\n', 'LINE 10\n'))
        })

        for (const [name, documentEol, fixEol] of [
            ['LF fix on a CRLF file', '\r\n', '\n'],
            ['CRLF fix on a CRLF file', '\r\n', '\r\n'],
            ['CRLF fix on an LF file', '\n', '\r\n'],
        ]) {
            it(`keeps the file's line endings: ${name}`, async function () {
                setUp(['a', 'b', 'c', 'd', ''].join(documentEol))
                Object.defineProperty(documentMock, 'eol', {
                    get: () => (documentEol === '\r\n' ? vscode.EndOfLine.CRLF : vscode.EndOfLine.LF),
                })
                codeScanIssue.suggestedFixes = [
                    { description: 'fix', code: ['@@ -1,3 +1,4 @@', ' a', '-b', '+B', '+B2', ' c'].join(fixEol) },
                ]
                await targetCommand.execute(codeScanIssue, 'sample.py', 'webview')
                assert.deepStrictEqual(
                    edits.map((e) => e.text),
                    [`B${documentEol}B2${documentEol}`]
                )
                assert.deepStrictEqual(edits[0].range, new vscode.Range(1, 0, 2, 0))
            })
        }

        for (const [name, change] of [
            ['edited', (doc: MockDocument) => Object.defineProperty(doc, 'version', { get: () => 1 })],
            ['closed', (doc: MockDocument) => Object.defineProperty(doc, 'isClosed', { get: () => true })],
        ] as const) {
            it(`shows an error when the document is ${name} while applying`, async function () {
                setUp(twentyLines)
                const saveSpy = sandbox.spy(documentMock, 'save')
                // The second open is the one inside getPatchedCode: change the document there.
                openTextDocumentMock.onSecondCall().callsFake(async () => {
                    change(documentMock)
                    return documentMock
                })
                codeScanIssue.suggestedFixes = [
                    { description: 'fix', code: '@@ -9,3 +9,3 @@\n line 9\n-line 10\n+LINE 10\n line 11' },
                ]
                await targetCommand.execute(codeScanIssue, 'sample.py', 'webview')

                assert.ok(openTextDocumentMock.calledTwice)
                assert.ok(applyEditMock.notCalled)
                assert.ok(saveSpy.notCalled)
                assert.ok(removeIssueMock.notCalled)
                assert.ok(
                    getTestWindow().shownMessages.some(
                        (message) => message.message === 'Failed to apply suggested code fix.'
                    )
                )
                assertTelemetry('codewhisperer_codeScanIssueApplyFix', {
                    result: 'Failed',
                    reasonDesc: 'Document changed while applying the fix',
                })
            })
        }

        it('shows an error when the document changed after Open Diff', async function () {
            setUp(twentyLines)
            const saveSpy = sandbox.spy(documentMock, 'save')
            codeScanIssue.suggestedFixes = [
                { description: 'fix', code: '@@ -9,3 +9,3 @@\n line 9\n-line 10\n+LINE 10\n line 11' },
            ]
            // The mock document is at version 0; Open Diff ran at version 1.
            await targetCommand.execute(codeScanIssue, 'sample.py', 'webview', 1)

            assert.ok(applyEditMock.notCalled)
            assert.ok(saveSpy.notCalled)
            assert.ok(removeIssueMock.notCalled)
            assertTelemetry('codewhisperer_codeScanIssueApplyFix', {
                result: 'Failed',
                reasonDesc: 'Document changed while applying the fix',
            })
        })

        it('applies the fix when the document is still at the Open Diff version', async function () {
            setUp(twentyLines)
            codeScanIssue.suggestedFixes = [
                { description: 'fix', code: '@@ -9,3 +9,3 @@\n line 9\n-line 10\n+LINE 10\n line 11' },
            ]
            await targetCommand.execute(codeScanIssue, 'sample.py', 'webview', 0)
            assert.strictEqual(writtenText(), twentyLines.replace('line 10\n', 'LINE 10\n'))
        })

        it('applies the fix in a real document after lines were added above the finding', async function () {
            const folder = await TestFolder.create()
            const filePath = await folder.write('drift.py', twentyLines)
            const document = await vscode.workspace.openTextDocument(filePath)
            const insert = new vscode.WorkspaceEdit()
            insert.insert(document.uri, new vscode.Position(0, 0), 'new 1\nnew 2\nnew 3\nnew 4\nnew 5\nnew 6\n')
            assert.ok(await vscode.workspace.applyEdit(insert))
            sandbox.stub(diagnosticsProvider, 'removeDiagnostic').value(removeDiagnosticMock)
            targetCommand = testCommand(applySecurityFix)
            // Hunk header still points at the line numbers from before the insert.
            codeScanIssue.suggestedFixes = [
                {
                    description: 'fix',
                    code:
                        '--- buggyCode\n+++ fixCode\n@@ -7,7 +7,8 @@\n' +
                        ' line 7\n line 8\n line 9\n-line 10\n+import os\n+LINE 10\n line 11\n line 12\n line 13',
                },
            ]
            await targetCommand.execute(codeScanIssue, filePath, 'webview')

            assert.strictEqual(
                document.getText(),
                'new 1\nnew 2\nnew 3\nnew 4\nnew 5\nnew 6\n' + twentyLines.replace('line 10\n', 'import os\nLINE 10\n')
            )
        })

        it('applies a fix whose hunk header line counts differ from its body', async function () {
            const content = 'first line\nsecond line\nthird line\nfourth line\nfifth line'
            setUp(content)
            codeScanIssue.suggestedFixes = [
                {
                    code: '@@ -1,1 +1,1 @@\n first line\n changed\n-third line\n+changed\n foobar\n fifth line',
                    description: 'dummy',
                },
            ]
            await targetCommand.execute(codeScanIssue, 'sample.py', 'webview')
            assert.strictEqual(writtenText(), 'first line\nsecond line\nchanged\nfourth line\nfifth line')
        })
    })
})
