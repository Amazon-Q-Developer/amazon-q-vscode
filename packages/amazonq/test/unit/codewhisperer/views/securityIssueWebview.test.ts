/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert'
import * as sinon from 'sinon'
import * as vscode from 'vscode'
import { SecurityIssueProvider, SecurityIssueWebview } from 'aws-core-vscode/codewhisperer'
import { diffUtilities as diffUtils } from 'aws-core-vscode/shared'
import { createCodeScanIssue, createMockDocument, getTestWindow } from 'aws-core-vscode/test'

describe('SecurityIssueWebview', function () {
    const filePath = 'sample.py'
    const panelCode = '@@ -6,1 +6,1 @@\n-a\n+b'
    const storedCode = '@@ -9,1 +9,1 @@\n-a\n+b'
    let sandbox: sinon.SinonSandbox
    let webview: SecurityIssueWebview
    let previewDiffStub: sinon.SinonStub
    let executeCommandStub: sinon.SinonStub
    let version: number
    let previousIssues: typeof SecurityIssueProvider.instance.issues

    beforeEach(function () {
        sandbox = sinon.createSandbox()
        previousIssues = SecurityIssueProvider.instance.issues
        version = 0
        const document = createMockDocument('a\n', filePath)
        Object.defineProperty(document, 'version', { get: () => version })
        sandbox.stub(vscode.workspace, 'openTextDocument').resolves(document)
        previewDiffStub = sandbox.stub(diffUtils, 'previewDiff').resolves()
        executeCommandStub = sandbox.stub(vscode.commands, 'executeCommand').resolves()

        // The panel keeps the issue it was opened with; the provider has the latest copy.
        const panelIssue = createCodeScanIssue({
            findingId: 'finding-1',
            suggestedFixes: [{ description: 'fix', code: panelCode }],
        })
        const storedIssue = { ...panelIssue, suggestedFixes: [{ description: 'fix', code: storedCode }] }
        SecurityIssueProvider.instance.issues = [{ filePath, issues: [storedIssue] }]
        webview = new SecurityIssueWebview()
        webview.setIssue(panelIssue)
        webview.setFilePath(filePath)
    })

    afterEach(function () {
        sandbox.restore()
        SecurityIssueProvider.instance.issues = previousIssues
    })

    function applyCall() {
        return executeCommandStub.getCalls().find((c) => c.args[0] === 'aws.amazonq.applySecurityFix')
    }

    function appliedIssueCode() {
        return applyCall()?.args[1]?.suggestedFixes[0].code
    }

    function storeIssues(...groups: { filePath: string; codes: string[] }[]) {
        SecurityIssueProvider.instance.issues = groups.map((group) => ({
            filePath: group.filePath,
            issues: group.codes.map((code) =>
                createCodeScanIssue({ findingId: 'finding-1', suggestedFixes: [{ description: 'fix', code }] })
            ),
        }))
    }

    it('uses the stored fix for Open Diff and Accept', async function () {
        await webview.openDiff()
        await webview.applyFix()

        assert.strictEqual(previewDiffStub.firstCall.args[1], storedCode)
        assert.strictEqual(appliedIssueCode(), storedCode)
    })

    it('shows the fixed code from the current fix', async function () {
        const getPatchedCodeStub = sandbox.stub(diffUtils, 'getPatchedCode').resolves('b')
        await webview.getFixedCode()
        assert.strictEqual(getPatchedCodeStub.firstCall.args[1], storedCode)
    })

    it('uses the panel issue when the provider no longer has it', async function () {
        SecurityIssueProvider.instance.issues = []
        await webview.applyFix()
        assert.strictEqual(appliedIssueCode(), panelCode)
    })

    it('uses the panel issue when the stored issue is not unique', async function () {
        storeIssues({ filePath, codes: [storedCode, '@@ -1,1 +1,1 @@\n-x\n+y'] })
        await webview.openDiff()
        await webview.applyFix()

        assert.strictEqual(previewDiffStub.firstCall.args[1], panelCode)
        assert.strictEqual(appliedIssueCode(), panelCode)
    })

    it("looks up the stored issue in the panel's file only", async function () {
        storeIssues({ filePath: 'other.py', codes: [storedCode] })
        await webview.openDiff()
        await webview.applyFix()

        assert.strictEqual(previewDiffStub.firstCall.args[1], panelCode)
        assert.strictEqual(appliedIssueCode(), panelCode)
    })

    it('passes the previewed document version to the apply command', async function () {
        version = 4
        await webview.openDiff()
        await webview.applyFix()
        assert.strictEqual(applyCall()?.args[4], 4)
    })

    it('shows the diff again instead of applying when the file changed after the diff was opened', async function () {
        await webview.openDiff()
        version = 1
        await webview.applyFix()

        assert.strictEqual(appliedIssueCode(), undefined)
        assert.ok(previewDiffStub.calledTwice)
        assert.ok(
            getTestWindow().shownMessages.some((message) =>
                message.message.startsWith('The file changed after the diff was opened.')
            )
        )

        await webview.applyFix()
        assert.strictEqual(appliedIssueCode(), storedCode)
    })

    it('applies without a diff check when the diff was never opened', async function () {
        version = 5
        await webview.applyFix()
        assert.strictEqual(appliedIssueCode(), storedCode)
        assert.strictEqual(applyCall()?.args[4], undefined)
    })
})
