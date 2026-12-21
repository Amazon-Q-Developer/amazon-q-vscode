/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import * as vscode from 'vscode'
import { SecurityIssueProvider, CodeScansState } from 'aws-core-vscode/codewhisperer'
import { createCodeScanIssue, createMockDocument, createTextDocumentChangeEvent } from 'aws-core-vscode/test'
import assert from 'assert'

class MockProvider extends SecurityIssueProvider {}

describe('securityIssueProvider', () => {
    let mockProvider: MockProvider
    let mockDocument: vscode.TextDocument

    beforeEach(() => {
        mockProvider = new MockProvider()
        mockDocument = createMockDocument('def two_sum(nums, target):\nfor', 'test.py', 'python')
    })

    it('removes the issue if the document change on the same line if auto scan is disabled', async () => {
        await CodeScansState.instance.setScansEnabled(false)
        mockProvider.issues = [{ filePath: mockDocument.fileName, issues: [createCodeScanIssue()] }]

        assert.strictEqual(mockProvider.issues[0].issues.length, 1)

        const changeEvent = createTextDocumentChangeEvent(mockDocument, new vscode.Range(0, 0, 0, 0), 'a')
        mockProvider.handleDocumentChange(changeEvent)

        assert.strictEqual(mockProvider.issues[0].issues.length, 0)
    })

    it('offsets the existing issue down a line if a new line is inserted above', () => {
        mockProvider.issues = [
            { filePath: mockDocument.fileName, issues: [createCodeScanIssue({ startLine: 1, endLine: 2 })] },
        ]
        assert.strictEqual(mockProvider.issues[0].issues[0].startLine, 1)
        assert.strictEqual(mockProvider.issues[0].issues[0].endLine, 2)
        assert.ok(mockProvider.issues[0].issues[0].suggestedFixes[0].code?.startsWith('@@ -1,1 +1,1 @@'))

        const changeEvent = createTextDocumentChangeEvent(mockDocument, new vscode.Range(0, 0, 0, 0), '\n')
        mockProvider.handleDocumentChange(changeEvent)

        assert.strictEqual(mockProvider.issues[0].issues[0].startLine, 2)
        assert.strictEqual(mockProvider.issues[0].issues[0].endLine, 3)
        assert.ok(mockProvider.issues[0].issues[0].suggestedFixes[0].code?.startsWith('@@ -2,1 +2,1 @@'))
    })

    it('does not move the issue if the document changed below the line', () => {
        mockProvider.issues = [{ filePath: mockDocument.fileName, issues: [createCodeScanIssue()] }]

        assert.strictEqual(mockProvider.issues[0].issues[0].startLine, 0)
        assert.strictEqual(mockProvider.issues[0].issues[0].endLine, 1)
        assert.ok(mockProvider.issues[0].issues[0].suggestedFixes[0].code?.startsWith('@@ -1,1 +1,1 @@'))

        const changeEvent = createTextDocumentChangeEvent(mockDocument, new vscode.Range(2, 0, 2, 0), '\n')
        mockProvider.handleDocumentChange(changeEvent)

        assert.strictEqual(mockProvider.issues[0].issues[0].startLine, 0)
        assert.strictEqual(mockProvider.issues[0].issues[0].endLine, 1)
        assert.ok(mockProvider.issues[0].issues[0].suggestedFixes[0].code?.startsWith('@@ -1,1 +1,1 @@'))
    })

    it('should do nothing if no content changes', () => {
        mockProvider.issues = [
            { filePath: mockDocument.fileName, issues: [createCodeScanIssue({ startLine: 1, endLine: 2 })] },
        ]

        assert.strictEqual(mockProvider.issues[0].issues[0].startLine, 1)
        assert.strictEqual(mockProvider.issues[0].issues[0].endLine, 2)
        assert.ok(mockProvider.issues[0].issues[0].suggestedFixes[0].code?.startsWith('@@ -1,1 +1,1 @@'))

        const changeEvent = createTextDocumentChangeEvent(mockDocument, new vscode.Range(0, 0, 0, 0), '')
        changeEvent.contentChanges = []
        mockProvider.handleDocumentChange(changeEvent)

        assert.strictEqual(mockProvider.issues[0].issues[0].startLine, 1)
        assert.strictEqual(mockProvider.issues[0].issues[0].endLine, 2)
        assert.ok(mockProvider.issues[0].issues[0].suggestedFixes[0].code?.startsWith('@@ -1,1 +1,1 @@'))
    })

    it('should do nothing if file path does not match', () => {
        mockProvider.issues = [{ filePath: 'some/path', issues: [createCodeScanIssue({ startLine: 1, endLine: 2 })] }]
        assert.strictEqual(mockProvider.issues[0].issues[0].startLine, 1)
        assert.strictEqual(mockProvider.issues[0].issues[0].endLine, 2)
        assert.ok(mockProvider.issues[0].issues[0].suggestedFixes[0].code?.startsWith('@@ -1,1 +1,1 @@'))

        const changeEvent = createTextDocumentChangeEvent(mockDocument, new vscode.Range(0, 0, 0, 0), '\n')
        mockProvider.handleDocumentChange(changeEvent)

        assert.strictEqual(mockProvider.issues[0].issues[0].startLine, 1)
        assert.strictEqual(mockProvider.issues[0].issues[0].endLine, 2)
        assert.ok(mockProvider.issues[0].issues[0].suggestedFixes[0].code?.startsWith('@@ -1,1 +1,1 @@'))
    })

    describe('removeIssue', () => {
        it('should remove an issue from the issue list', () => {
            mockProvider.issues = [
                {
                    filePath: mockDocument.fileName,
                    issues: [
                        createCodeScanIssue({ findingId: 'finding-1' }),
                        createCodeScanIssue({ findingId: 'finding-2' }),
                    ],
                },
            ]
            mockProvider.removeIssue(
                vscode.Uri.file(mockDocument.fileName),
                createCodeScanIssue({ findingId: 'finding-1' })
            )

            assert.strictEqual(mockProvider.issues[0].issues.length, 1)
            assert.strictEqual(mockProvider.issues[0].issues[0].findingId, 'finding-2')
        })

        it('should not remove an issue if file path does not match', () => {
            mockProvider.issues = [
                {
                    filePath: mockDocument.fileName,
                    issues: [
                        createCodeScanIssue({ findingId: 'finding-1' }),
                        createCodeScanIssue({ findingId: 'finding-2' }),
                    ],
                },
            ]
            mockProvider.removeIssue(vscode.Uri.file('some/path'), createCodeScanIssue({ findingId: 'finding-1' }))

            assert.strictEqual(mockProvider.issues[0].issues.length, 2)
        })
    })

    describe('keeps the hunk headers of a suggested fix in step with the document', () => {
        function shiftFix(code: string, change: { range: vscode.Range; text: string }) {
            mockProvider.issues = [
                {
                    filePath: mockDocument.fileName,
                    issues: [
                        createCodeScanIssue({
                            startLine: 5,
                            endLine: 6,
                            suggestedFixes: [{ description: 'fix', code }],
                        }),
                    ],
                },
            ]
            mockProvider.handleDocumentChange(createTextDocumentChangeEvent(mockDocument, change.range, change.text))
            return mockProvider.issues[0].issues[0].suggestedFixes[0].code
        }
        const insertThreeLines = { range: new vscode.Range(0, 0, 0, 0), text: '\n\n\n' }

        it('shifts every hunk header of a fix that starts with file headers', () => {
            const code = '--- buggyCode\n+++ fixCode\n@@ -6,2 +6,2 @@\n a\n-b\n+c\n@@ -20,1 +20,2 @@\n-d\n+e\n+f'
            assert.strictEqual(
                shiftFix(code, insertThreeLines),
                '--- buggyCode\n+++ fixCode\n@@ -9,2 +9,2 @@\n a\n-b\n+c\n@@ -23,1 +23,2 @@\n-d\n+e\n+f'
            )
        })

        it('shifts a hunk header without line counts', () => {
            assert.strictEqual(
                shiftFix('--- buggyCode\n+++ fixCode\n@@ -6 +6 @@\n-a\n+b', insertThreeLines),
                '--- buggyCode\n+++ fixCode\n@@ -9 +9 @@\n-a\n+b'
            )
        })

        it('never shifts a hunk start below line 1', () => {
            const deleteFourLines = { range: new vscode.Range(0, 0, 4, 0), text: '' }
            assert.strictEqual(
                shiftFix('--- buggyCode\n+++ fixCode\n@@ -2,5 +2,5 @@\n a\n-b\n+c', deleteFourLines),
                '--- buggyCode\n+++ fixCode\n@@ -1,5 +1,5 @@\n a\n-b\n+c'
            )
        })

        it('keeps a zero hunk start at zero', () => {
            assert.strictEqual(
                shiftFix('--- buggyCode\n+++ fixCode\n@@ -0,0 +6,1 @@\n+a', insertThreeLines),
                '--- buggyCode\n+++ fixCode\n@@ -0,0 +9,1 @@\n+a'
            )
        })

        it('does not change header-like text inside a line', () => {
            assert.strictEqual(
                shiftFix('@@ -6,2 +6,2 @@\n x = "@@ -6,2 +6,2 @@"\n-a\n+b', insertThreeLines),
                '@@ -9,2 +9,2 @@\n x = "@@ -6,2 +6,2 @@"\n-a\n+b'
            )
        })
    })
})
