/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import * as vscode from 'vscode'
import { AggregatedCodeScanIssue, CodeScanIssue, SuggestedFix } from '../models/model'
import { randomUUID } from '../../shared/crypto'
import { CodeAnalysisScope, displayFindingsDetectorName } from '../models/constants'
import { getFilePathKey, resolveWorkspaceFilePath } from '../../shared/filesystemUtilities'

export interface ValidatedSecurityIssue {
    issue: CodeScanIssue
    filePath: string
}

export class SecurityIssueProvider {
    static #instance: SecurityIssueProvider
    public static get instance() {
        return (this.#instance ??= new this())
    }

    private _issues: AggregatedCodeScanIssue[] = []
    private readonly _issueGroupsByPath = new Map<string, AggregatedCodeScanIssue>()
    public get issues() {
        return this._issues
    }

    public set issues(issues: AggregatedCodeScanIssue[]) {
        this._issues = issues
        this.rebuildIssueGroupIndex()
    }

    private _ignoredFindingsCount = 0
    public get ignoredFindingsCount() {
        return this._ignoredFindingsCount
    }

    public set ignoredFindingsCount(ignoredFindingsCount: number) {
        this._ignoredFindingsCount = ignoredFindingsCount
    }

    private _id: string = randomUUID()
    public get id() {
        return this._id
    }

    public set id(id: string) {
        this._id = id
    }

    /**
     * Resolves command arguments back to the finding stored by the provider.
     * Caller-supplied issue contents are never trusted. Agentic findings are
     * additionally revalidated against the current workspace boundary.
     */
    public async resolveIssueForCommand(
        requestedIssue: CodeScanIssue,
        requestedFilePath: string
    ): Promise<ValidatedSecurityIssue | undefined> {
        let group = this.findIssueGroup(requestedFilePath)
        if (!group) {
            const normalizedRequestedPath = await resolveWorkspaceFilePath(requestedFilePath)
            group = normalizedRequestedPath ? this.findIssueGroup(normalizedRequestedPath) : undefined
        }
        const issue = group ? this.findStoredIssue(group, requestedIssue) : undefined
        if (!group || !issue) {
            return undefined
        }

        if (issue.codeAnalysisScope === CodeAnalysisScope.AGENTIC) {
            if (!(await resolveWorkspaceFilePath(group.filePath))) {
                return undefined
            }
        }

        return { issue, filePath: group.filePath }
    }

    public findIssueGroup(filePath: string): AggregatedCodeScanIssue | undefined {
        return this._issueGroupsByPath.get(getFilePathKey(filePath))
    }

    public handleDocumentChange(event: vscode.TextDocumentChangeEvent) {
        // handleDocumentChange function may be triggered while testing by our own code generation.
        if (!event.contentChanges || event.contentChanges.length === 0) {
            return
        }
        const { changedRange, changedText, lineOffset } = event.contentChanges.reduce(
            (acc, change) => ({
                changedRange: acc.changedRange.union(change.range),
                changedText: acc.changedText + change.text,
                lineOffset: acc.lineOffset + this._getLineOffset(change.range, change.text),
            }),
            {
                changedRange: event.contentChanges[0].range,
                changedText: '',
                lineOffset: 0,
            }
        )

        const group = this.findIssueGroup(event.document.fileName)
        if (!group) {
            return
        }
        group.issues = group.issues
            .filter((issue) => {
                const range = new vscode.Range(
                    issue.startLine,
                    0,
                    issue.startLine === issue.endLine ? issue.endLine + 1 : issue.endLine,
                    0
                )

                const intersection = changedRange.intersection(range)
                return !(intersection && (/\S/.test(changedText) || changedText === ''))
            })
            .map((issue) => {
                if (issue.startLine < changedRange.end.line) {
                    return issue
                }
                return {
                    ...issue,
                    startLine: issue.startLine + lineOffset,
                    endLine: issue.endLine + lineOffset,
                    suggestedFixes: issue.suggestedFixes.map((fix) => this._offsetSuggestedFix(fix, lineOffset)),
                }
            })
    }

    private _getLineOffset(range: vscode.Range, text: string) {
        const originLines = range.end.line - range.start.line + 1
        const changedLines = text.split('\n').length
        return changedLines - originLines
    }

    private _offsetSuggestedFix(suggestedFix: SuggestedFix, lines: number): SuggestedFix {
        return {
            ...suggestedFix,
            code: suggestedFix.code?.replace(
                /^(@@ -)(\d+)(,\d+ \+)(\d+)(,\d+ @@)/,
                function (_fullMatch, ...groups: string[]) {
                    return (
                        groups[0] +
                        String(parseInt(groups[1]) + lines) +
                        groups[2] +
                        String(parseInt(groups[3]) + lines) +
                        groups[4]
                    )
                }
            ),
            references:
                suggestedFix.references?.map((ref) => ({
                    ...ref,
                    recommendationContentSpan: {
                        ...ref.recommendationContentSpan,
                        start: Number(ref.recommendationContentSpan?.start) + lines,
                        end: Number(ref.recommendationContentSpan?.end) + lines,
                    },
                })) ?? [],
        }
    }

    public removeIssue(uri: vscode.Uri, issue: CodeScanIssue) {
        const group = this.findIssueGroup(uri.fsPath)
        if (group) {
            const storedIssue = this.findStoredIssue(group, issue)
            if (storedIssue) {
                group.issues = group.issues.filter((candidate) => candidate !== storedIssue)
            }
        }
    }

    public updateIssue(issue: CodeScanIssue, filePath?: string) {
        const targetGroup = filePath ? this.findIssueGroup(filePath) : undefined
        const groups = filePath ? (targetGroup ? [targetGroup] : []) : this._issues
        for (const group of groups) {
            const storedIssue = this.findStoredIssue(group, issue)
            if (storedIssue) {
                group.issues = group.issues.map((candidate) => (candidate === storedIssue ? issue : candidate))
            }
        }
    }

    public mergeIssues(newIssues: AggregatedCodeScanIssue) {
        const existingGroup = this.findIssueGroupFor(newIssues)
        if (!existingGroup) {
            this._issues.push(newIssues)
            this.indexIssueGroup(newIssues)
            return
        }

        this.addFilePathAliases(existingGroup, [newIssues.filePath, ...(newIssues.filePathAliases ?? [])])
        existingGroup.issues.push(...newIssues.issues.filter((issue) => !this.isExistingIssue(issue, existingGroup)))
    }

    public mergeIssuesDisplayFindings(newIssues: AggregatedCodeScanIssue, fromQCA: boolean) {
        const existingGroup = this.findIssueGroupFor(newIssues)
        if (!existingGroup) {
            this._issues.push(newIssues)
            this.indexIssueGroup(newIssues)
            return
        }

        this.addFilePathAliases(existingGroup, [newIssues.filePath, ...(newIssues.filePathAliases ?? [])])
        existingGroup.issues = [
            ...existingGroup.issues.filter(
                // if the incoming findings are from QCA review, then keep only existing findings from displayFindings
                // if the incoming findings are not from QCA review, then keep only the existing QCA findings
                (issue) => fromQCA === (issue.detectorName === displayFindingsDetectorName)
            ),
            ...newIssues.issues,
        ]
    }

    private isExistingIssue(issue: CodeScanIssue, group: AggregatedCodeScanIssue) {
        return group.issues.find(
            (candidate) =>
                candidate.title === issue.title &&
                candidate.startLine === issue.startLine &&
                candidate.endLine === issue.endLine
        )
    }

    private findStoredIssue(group: AggregatedCodeScanIssue, requestedIssue: CodeScanIssue): CodeScanIssue | undefined {
        const matchingIssues = group.issues.filter((candidate) => candidate.findingId === requestedIssue.findingId)
        if (matchingIssues.length === 1) {
            return matchingIssues[0]
        }

        const matchingIdentity = matchingIssues.filter(
            (candidate) =>
                candidate.title === requestedIssue.title &&
                candidate.detectorId === requestedIssue.detectorId &&
                candidate.ruleId === requestedIssue.ruleId &&
                candidate.startLine === requestedIssue.startLine &&
                candidate.endLine === requestedIssue.endLine
        )
        return matchingIdentity.length === 1 ? matchingIdentity[0] : undefined
    }

    private rebuildIssueGroupIndex() {
        this._issueGroupsByPath.clear()
        for (const group of this._issues) {
            this.indexIssueGroup(group)
        }
    }

    private indexIssueGroup(group: AggregatedCodeScanIssue) {
        this._issueGroupsByPath.set(getFilePathKey(group.filePath), group)
        for (const alias of group.filePathAliases ?? []) {
            this._issueGroupsByPath.set(getFilePathKey(alias), group)
        }
    }

    private findIssueGroupFor(group: AggregatedCodeScanIssue): AggregatedCodeScanIssue | undefined {
        return (
            this.findIssueGroup(group.filePath) ??
            group.filePathAliases
                ?.map((alias) => this.findIssueGroup(alias))
                .find((candidate) => candidate !== undefined)
        )
    }

    private addFilePathAliases(group: AggregatedCodeScanIssue, aliases: string[] | undefined) {
        for (const alias of aliases ?? []) {
            if (!(group.filePathAliases ?? []).includes(alias)) {
                group.filePathAliases = [...(group.filePathAliases ?? []), alias]
            }
            this._issueGroupsByPath.set(getFilePathKey(alias), group)
        }
    }
}
