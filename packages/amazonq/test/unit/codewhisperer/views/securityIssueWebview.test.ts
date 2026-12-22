/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert'
import * as sinon from 'sinon'
import * as vscode from 'vscode'
import { SecurityIssueProvider, SecurityIssueWebview } from 'aws-core-vscode/codewhisperer'
import { diffUtilities as diffUtils, globals, randomUUID, waitUntil } from 'aws-core-vscode/shared'
import { closeAllEditors, createCodeScanIssue, getTestWindow, TestFolder } from 'aws-core-vscode/test'

describe('SecurityIssueWebview', function () {
    const content = 'a\nb\nc\n'
    const panelCode = '@@ -2,1 +2,1 @@\n-b\n+PANEL'
    const storedCode = '@@ -2,1 +2,1 @@\n-b\n+STORED'
    const withPanelFix = 'a\nPANEL\nc\n'
    const withStoredFix = 'a\nSTORED\nc\n'
    let sandbox: sinon.SinonSandbox
    let webview: SecurityIssueWebview
    let previewDiffStub: sinon.SinonStub
    let filePath: string
    let document: vscode.TextDocument
    let previousIssues: typeof SecurityIssueProvider.instance.issues
    let otherDocuments: vscode.TextDocument[]
    let applies: number

    function issueWith(code: string) {
        return createCodeScanIssue({
            findingId: 'finding-1',
            startLine: 1,
            endLine: 2,
            suggestedFixes: [{ description: 'fix', code }],
        })
    }

    function storeIssues(...groups: { filePath: string; codes: string[] }[]) {
        SecurityIssueProvider.instance.issues = groups.map((group) => ({
            filePath: group.filePath,
            issues: group.codes.map((code) => issueWith(code)),
        }))
    }

    /** Number of finished Accept commands, from their telemetry. The command records it last. */
    function finishedApplies() {
        return globals.telemetry.logger
            .query({ metricName: 'codewhisperer_codeScanIssueApplyFix' })
            .filter((m) => m.codeFixAction === 'applyFix').length
    }

    /** Waits for Accept to finish writing the file and returns the new text. */
    async function textAfterApply(before: string) {
        return textOf(document, before)
    }

    /** Fails if the document text changes within a second. */
    async function assertNoChange(text: string) {
        const changed = await waitUntil(async () => document.getText() !== text, { timeout: 1000, interval: 20 })
        assert.strictEqual(changed, undefined, 'the document should not change')
        assert.strictEqual(document.getText(), text)
    }

    /**
     * Waits until `doc` differs from `before` and the Accept command has finished (it also opens the
     * file in an editor), then returns the text.
     */
    async function textOf(doc: vscode.TextDocument, before: string) {
        await waitUntil(async () => doc.getText() !== before, { timeout: 5000, interval: 20 })
        applies++
        assert.ok(
            await waitUntil(async () => finishedApplies() >= applies, { timeout: 5000, interval: 20 }),
            'Accept did not finish'
        )
        return doc.getText()
    }

    /**
     * Inserts a line at the top of the file and runs the same update the extension runs after an edit:
     * the provider shifts the stored finding, then the panel gets the shifted copy.
     */
    async function insertAtTopAndSync() {
        const changed = new Promise<vscode.TextDocumentChangeEvent>((resolve) => {
            const listener = vscode.workspace.onDidChangeTextDocument((e) => {
                if (e.document.uri.fsPath === document.uri.fsPath) {
                    listener.dispose()
                    resolve(e)
                }
            })
        })
        const edit = new vscode.WorkspaceEdit()
        edit.insert(document.uri, new vscode.Position(0, 0), 'd\n')
        assert.ok(await vscode.workspace.applyEdit(edit))
        SecurityIssueProvider.instance.handleDocumentChange(await changed)
        const shifted = SecurityIssueProvider.instance.issues
            .flatMap(({ issues }) => issues)
            .find((issue) => issue.findingId === 'finding-1')
        assert.ok(shifted)
        assert.ok(shifted.suggestedFixes[0].code?.startsWith('@@ -3,1 +3,1 @@'))
        webview.setIssue(shifted)
    }

    async function appendLine() {
        const edit = new vscode.WorkspaceEdit()
        edit.insert(document.uri, new vscode.Position(3, 0), 'd\n')
        assert.ok(await vscode.workspace.applyEdit(edit))
    }

    beforeEach(async function () {
        sandbox = sinon.createSandbox()
        previousIssues = SecurityIssueProvider.instance.issues
        otherDocuments = []
        applies = finishedApplies()
        const folder = await TestFolder.create()
        filePath = await folder.write(`panel-${randomUUID()}.py`, content)
        document = await vscode.workspace.openTextDocument(filePath)
        // Use the editor's spelling of the path, as the extension's edit handling does.
        filePath = document.fileName
        previewDiffStub = sandbox.stub(diffUtils, 'previewDiff').resolves()

        // The panel keeps the issue it was opened with; the provider has the latest copy.
        storeIssues({ filePath, codes: [storedCode] })
        webview = new SecurityIssueWebview()
        webview.setIssue(issueWith(panelCode))
        webview.setFilePath(filePath)
    })

    afterEach(async function () {
        sandbox.restore()
        SecurityIssueProvider.instance.issues = previousIssues
        // Leave no unsaved files or open editors for the tests that run next.
        for (const doc of [document, ...otherDocuments]) {
            if (doc.isDirty) {
                await doc.save()
            }
        }
        await closeAllEditors()
    })

    it('uses the stored fix for Open Diff and Accept', async function () {
        await webview.openDiff()
        await webview.applyFix()

        assert.strictEqual(previewDiffStub.firstCall.args[1], storedCode)
        assert.strictEqual(await textAfterApply(content), withStoredFix)
    })

    it('shows the fixed code from the current fix', async function () {
        const getPatchedCodeStub = sandbox.stub(diffUtils, 'getPatchedCode').resolves('b')
        await webview.getFixedCode()
        assert.strictEqual(getPatchedCodeStub.firstCall.args[1], storedCode)
    })

    it('uses the panel issue when the provider no longer has it', async function () {
        SecurityIssueProvider.instance.issues = []
        await webview.applyFix()
        assert.strictEqual(await textAfterApply(content), withPanelFix)
    })

    it('uses the panel issue when the stored issue is not unique', async function () {
        storeIssues({ filePath, codes: [storedCode, '@@ -1,1 +1,1 @@\n-a\n+OTHER'] })
        await webview.openDiff()
        await webview.applyFix()

        assert.strictEqual(previewDiffStub.firstCall.args[1], panelCode)
        assert.strictEqual(await textAfterApply(content), withPanelFix)
    })

    it("looks up the stored issue in the panel's file only", async function () {
        storeIssues({ filePath: filePath + '.other', codes: [storedCode] })
        await webview.openDiff()
        await webview.applyFix()

        assert.strictEqual(previewDiffStub.firstCall.args[1], panelCode)
        assert.strictEqual(await textAfterApply(content), withPanelFix)
    })

    it('shows the diff again instead of applying when the file changed after the diff was opened', async function () {
        await webview.openDiff()
        await appendLine()
        await webview.applyFix()

        await assertNoChange(content + 'd\n')
        assert.ok(previewDiffStub.calledTwice)
        assert.ok(
            getTestWindow().shownMessages.some((message) =>
                message.message.startsWith('The file changed after the diff was opened.')
            )
        )

        await webview.applyFix()
        assert.strictEqual(await textAfterApply(content + 'd\n'), withStoredFix + 'd\n')
    })

    it('shows the diff again when the finding was updated after an edit to the file', async function () {
        await webview.openDiff()
        await insertAtTopAndSync()
        await webview.applyFix()

        await assertNoChange('d\n' + content)
        assert.ok(previewDiffStub.calledTwice)
        assert.ok(
            getTestWindow().shownMessages.some((message) =>
                message.message.startsWith('The file changed after the diff was opened.')
            )
        )

        await webview.applyFix()
        assert.strictEqual(await textOf(document, 'd\n' + content), 'd\n' + withStoredFix)
    })

    it('does not keep the Open Diff check for a different finding', async function () {
        SecurityIssueProvider.instance.issues = [
            {
                filePath,
                issues: [
                    issueWith(storedCode),
                    createCodeScanIssue({
                        findingId: 'finding-2',
                        startLine: 1,
                        endLine: 2,
                        suggestedFixes: [{ description: 'fix', code: '@@ -2,1 +2,1 @@\n-b\n+OTHER' }],
                    }),
                ],
            },
        ]
        await webview.openDiff()
        await appendLine()
        webview.setIssue(SecurityIssueProvider.instance.issues[0].issues[1])
        await webview.applyFix()

        assert.strictEqual(await textOf(document, content + 'd\n'), 'a\nOTHER\nc\nd\n')
        assert.ok(previewDiffStub.calledOnce)
    })

    it('does not keep the Open Diff check for a different file', async function () {
        const folder = await TestFolder.create()
        const otherPath = await folder.write(`panel-${randomUUID()}.py`, content)
        const otherDocument = await vscode.workspace.openTextDocument(otherPath)
        otherDocuments.push(otherDocument)
        storeIssues({ filePath, codes: [storedCode] }, { filePath: otherPath, codes: [storedCode] })
        await appendLine()
        await webview.openDiff()
        webview.setIssue(issueWith(panelCode))
        webview.setFilePath(otherPath)
        await webview.applyFix()

        assert.strictEqual(await textOf(otherDocument, content), withStoredFix)
        assert.strictEqual(document.getText(), content + 'd\n')
        assert.ok(previewDiffStub.calledOnce)
    })

    it('applies without a diff check when the diff was never opened', async function () {
        await appendLine()
        await webview.applyFix()
        assert.strictEqual(await textAfterApply(content + 'd\n'), withStoredFix + 'd\n')
    })
})
