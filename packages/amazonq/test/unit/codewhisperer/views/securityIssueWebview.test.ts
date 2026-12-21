/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert'
import * as sinon from 'sinon'
import * as vscode from 'vscode'
import { SecurityIssueProvider, SecurityIssueWebview } from 'aws-core-vscode/codewhisperer'
import { diffUtilities as diffUtils, randomUUID, waitUntil } from 'aws-core-vscode/shared'
import { createCodeScanIssue, getTestWindow, TestFolder } from 'aws-core-vscode/test'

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

    /** Waits for Accept to finish writing the file and returns the new text. */
    async function textAfterApply(before: string) {
        await waitUntil(async () => document.getText() !== before, { timeout: 5000, interval: 20 })
        return document.getText()
    }

    /** Fails if the document text changes within a second. */
    async function assertNoChange(text: string) {
        const changed = await waitUntil(async () => document.getText() !== text, { timeout: 1000, interval: 20 })
        assert.strictEqual(changed, undefined, 'the document should not change')
        assert.strictEqual(document.getText(), text)
    }

    async function appendLine() {
        const edit = new vscode.WorkspaceEdit()
        edit.insert(document.uri, new vscode.Position(3, 0), 'd\n')
        assert.ok(await vscode.workspace.applyEdit(edit))
    }

    beforeEach(async function () {
        sandbox = sinon.createSandbox()
        previousIssues = SecurityIssueProvider.instance.issues
        const folder = await TestFolder.create()
        filePath = await folder.write(`panel-${randomUUID()}.py`, content)
        document = await vscode.workspace.openTextDocument(filePath)
        previewDiffStub = sandbox.stub(diffUtils, 'previewDiff').resolves()

        // The panel keeps the issue it was opened with; the provider has the latest copy.
        storeIssues({ filePath, codes: [storedCode] })
        webview = new SecurityIssueWebview()
        webview.setIssue(issueWith(panelCode))
        webview.setFilePath(filePath)
    })

    afterEach(function () {
        sandbox.restore()
        SecurityIssueProvider.instance.issues = previousIssues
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

    it('applies without a diff check when the diff was never opened', async function () {
        await appendLine()
        await webview.applyFix()
        assert.strictEqual(await textAfterApply(content + 'd\n'), withStoredFix + 'd\n')
    })
})
