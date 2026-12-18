/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert'
import * as path from 'path'
import * as vscode from 'vscode'
import { realpathSync } from 'fs' // eslint-disable-line no-restricted-imports
import { SecurityIssueProvider } from '../../codewhisperer/service/securityIssueProvider'
import { createCodeScanIssue } from './testUtil'
import { CodeAnalysisScope, displayFindingsDetectorName } from '../../codewhisperer/models/constants'
import { AggregatedCodeScanIssue } from '../../codewhisperer/models/model'
import { TestFolder } from '../testUtil'

describe('mergeIssuesDisplayFindings', () => {
    let provider: SecurityIssueProvider
    const testFilePath = '/test/file.py'

    beforeEach(() => {
        provider = Object.create(SecurityIssueProvider.prototype)
        provider.issues = []
    })

    it('should add new issues when no existing group', () => {
        const newIssues: AggregatedCodeScanIssue = {
            filePath: testFilePath,
            issues: [createCodeScanIssue({ findingId: 'new-1' })],
        }

        provider.mergeIssuesDisplayFindings(newIssues, true)

        assert.strictEqual(provider.issues.length, 1)
        assert.strictEqual(provider.issues[0].filePath, testFilePath)
        assert.strictEqual(provider.issues[0].issues.length, 1)
        assert.strictEqual(provider.issues[0].issues[0].findingId, 'new-1')
    })

    it('should keep displayFindings when fromQCA is true', () => {
        provider.issues = [
            {
                filePath: testFilePath,
                issues: [
                    createCodeScanIssue({ findingId: 'qca-1', detectorName: 'QCA-detector' }),
                    createCodeScanIssue({ findingId: 'display-1', detectorName: displayFindingsDetectorName }),
                ],
            },
        ]

        const newIssues: AggregatedCodeScanIssue = {
            filePath: testFilePath,
            issues: [createCodeScanIssue({ findingId: 'new-qca-1', detectorName: 'QCA-detector' })],
        }

        provider.mergeIssuesDisplayFindings(newIssues, true)

        assert.strictEqual(provider.issues.length, 1)
        assert.strictEqual(provider.issues[0].issues.length, 2)

        const findingIds = provider.issues[0].issues.map((issue) => issue.findingId)
        assert.ok(findingIds.includes('display-1'))
        assert.ok(findingIds.includes('new-qca-1'))
        assert.ok(!findingIds.includes('qca-1'))
    })

    it('should keep QCA findings when fromQCA is false', () => {
        provider.issues = [
            {
                filePath: testFilePath,
                issues: [
                    createCodeScanIssue({ findingId: 'qca-1', detectorName: 'QCA-detector' }),
                    createCodeScanIssue({ findingId: 'display-1', detectorName: displayFindingsDetectorName }),
                ],
            },
        ]

        const newIssues: AggregatedCodeScanIssue = {
            filePath: testFilePath,
            issues: [createCodeScanIssue({ findingId: 'new-display-1', detectorName: displayFindingsDetectorName })],
        }

        provider.mergeIssuesDisplayFindings(newIssues, false)

        assert.strictEqual(provider.issues.length, 1)
        assert.strictEqual(provider.issues[0].issues.length, 2)

        const findingIds = provider.issues[0].issues.map((issue) => issue.findingId)
        assert.ok(findingIds.includes('qca-1'))
        assert.ok(findingIds.includes('new-display-1'))
        assert.ok(!findingIds.includes('display-1'))
    })

    describe('resolveIssueForCommand', () => {
        it('returns the stored finding instead of caller-supplied contents', async () => {
            const storedIssue = createCodeScanIssue({ title: 'stored title' })
            provider.issues = [{ filePath: testFilePath, issues: [storedIssue] }]
            const requestedIssue = { ...storedIssue, suggestedFixes: [{ description: 'attacker supplied' }] }

            const result = await provider.resolveIssueForCommand(requestedIssue, testFilePath)

            assert.strictEqual(result?.issue, storedIssue)
            assert.strictEqual(result?.filePath, testFilePath)
        })

        it('resolves an edited finding by its stable finding ID', async () => {
            const storedIssue = createCodeScanIssue({ title: 'updated title', startLine: 3, endLine: 4 })
            provider.issues = [{ filePath: testFilePath, issues: [storedIssue] }]
            const staleIssue = createCodeScanIssue({
                findingId: storedIssue.findingId,
                title: 'old title',
                startLine: 1,
                endLine: 2,
            })

            const result = await provider.resolveIssueForCommand(staleIssue, testFilePath)

            assert.strictEqual(result?.issue, storedIssue)
        })

        it('revalidates agentic findings against the current workspace', async () => {
            assert.ok(vscode.workspace.workspaceFolders)
            const filePath = realpathSync.native(
                path.join(
                    vscode.workspace.workspaceFolders[0].uri.fsPath,
                    'python3.7-plain-sam-app',
                    'hello_world',
                    'app.py'
                )
            )
            const issue = createCodeScanIssue({ codeAnalysisScope: CodeAnalysisScope.AGENTIC })
            provider.issues = [{ filePath, issues: [issue] }]

            const result = await provider.resolveIssueForCommand(issue, filePath)

            assert.strictEqual(result?.filePath, filePath)
        })

        it('rejects agentic findings outside the current workspace', async () => {
            const outsideFolder = await TestFolder.create()
            const filePath = await outsideFolder.write('outside.py', 'print("outside")')
            const issue = createCodeScanIssue({ codeAnalysisScope: CodeAnalysisScope.AGENTIC })
            provider.issues = [{ filePath, issues: [issue] }]

            assert.strictEqual(await provider.resolveIssueForCommand(issue, filePath), undefined)
        })

        it('preserves validated non-agentic single-file scans outside the workspace', async () => {
            const outsideFolder = await TestFolder.create()
            const filePath = await outsideFolder.write('outside.py', 'print("outside")')
            const issue = createCodeScanIssue()
            provider.issues = [{ filePath, issues: [issue] }]

            const result = await provider.resolveIssueForCommand(issue, filePath)

            assert.strictEqual(result?.filePath, filePath)
        })
    })
})
