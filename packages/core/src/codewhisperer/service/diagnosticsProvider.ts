/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import * as vscode from 'vscode'
import { CodeScanIssue, AggregatedCodeScanIssue } from '../models/model'
import { CodeAnalysisScope, codewhispererDiagnosticSourceLabel } from '../models/constants'
import { SecurityIssueTreeViewProvider } from './securityIssueTreeViewProvider'
import { SecurityIssueProvider } from './securityIssueProvider'
import { getFilePathKey } from '../../shared/filesystemUtilities'

export interface SecurityDiagnostic extends vscode.Diagnostic {
    findingId?: string
}

interface SecurityScanRender {
    securityDiagnosticCollection: vscode.DiagnosticCollection | undefined
    initialized: boolean
}

export const securityScanRender: SecurityScanRender = {
    securityDiagnosticCollection: undefined,
    initialized: false,
}

const diagnosticUrisByPath = new Map<string, vscode.Uri>()

export function initSecurityScanRender(
    securityRecommendationList: AggregatedCodeScanIssue[],
    editor: vscode.TextEditor | undefined,
    scope: CodeAnalysisScope,
    fromQCA: boolean = true,
    ignoredFindingsCount: number = 0
) {
    // fromQCA parameter is used to determine if the findings are coming from QCA or from displayFindings tool.
    // if the incoming findings are from QCA review, then keep only existing findings from displayFindings
    // if the incoming findings are not from QCA review, then keep only the existing QCA findings
    securityScanRender.securityDiagnosticCollection = createSecurityDiagnosticCollection()
    securityScanRender.initialized = false
    SecurityIssueProvider.instance.ignoredFindingsCount = ignoredFindingsCount
    if (scope === CodeAnalysisScope.FILE_ON_DEMAND && editor) {
        securityScanRender.securityDiagnosticCollection?.delete(editor.document.uri)
        diagnosticUrisByPath.delete(getFilePathKey(editor.document.uri.fsPath))
    } else if (scope === CodeAnalysisScope.PROJECT) {
        securityScanRender.securityDiagnosticCollection?.clear()
        diagnosticUrisByPath.clear()
    }
    for (const securityRecommendation of securityRecommendationList) {
        updateSecurityIssuesForProviders(securityRecommendation, scope === CodeAnalysisScope.FILE_AUTO, fromQCA)
        updateSecurityDiagnosticCollection(
            SecurityIssueProvider.instance.findIssueGroup(securityRecommendation.filePath) ?? securityRecommendation
        )
    }
    securityScanRender.initialized = true
    SecurityIssueTreeViewProvider.instance.refresh()
}

function updateSecurityIssuesForProviders(
    securityRecommendation: AggregatedCodeScanIssue,
    isAutoScope?: boolean,
    fromQCA: boolean = true
) {
    if (isAutoScope) {
        SecurityIssueProvider.instance.mergeIssues(securityRecommendation)
    } else {
        SecurityIssueProvider.instance.mergeIssuesDisplayFindings(securityRecommendation, fromQCA)
    }
    SecurityIssueTreeViewProvider.instance.refresh()
}

export function updateSecurityDiagnosticCollection(
    securityRecommendation: AggregatedCodeScanIssue,
    preserveRescanDiagnostics: boolean = false
) {
    const filePath = securityRecommendation.filePath
    const uri = vscode.Uri.file(filePath)
    const securityDiagnosticCollection = createSecurityDiagnosticCollection()
    diagnosticUrisByPath.set(getFilePathKey(filePath), uri)
    for (const alias of securityRecommendation.filePathAliases ?? []) {
        const aliasUri = vscode.Uri.file(alias)
        if (aliasUri.toString() !== uri.toString()) {
            securityDiagnosticCollection.delete(aliasUri)
        }
        diagnosticUrisByPath.set(getFilePathKey(alias), uri)
    }
    const rescanDiagnostics = preserveRescanDiagnostics
        ? (securityDiagnosticCollection.get(uri) ?? []).filter(
              (diagnostic) =>
                  diagnostic.severity === vscode.DiagnosticSeverity.Information &&
                  diagnostic.message.startsWith('Re-scan to validate the fix: ')
          )
        : []
    const securityDiagnostics = securityRecommendation.issues
        .filter((securityIssue) => securityIssue.visible)
        .map(createSecurityDiagnostic)
    securityDiagnosticCollection.set(uri, [...rescanDiagnostics, ...securityDiagnostics])
}

export function createSecurityDiagnostic(securityIssue: CodeScanIssue) {
    const range = new vscode.Range(securityIssue.startLine, 0, securityIssue.endLine, 0)
    const securityDiagnostic: SecurityDiagnostic = new vscode.Diagnostic(
        range,
        securityIssue.title,
        vscode.DiagnosticSeverity.Warning
    )
    securityDiagnostic.source = codewhispererDiagnosticSourceLabel
    securityDiagnostic.code = securityIssue.ruleId
    securityDiagnostic.findingId = securityIssue.findingId
    return securityDiagnostic
}

export function createSecurityDiagnosticCollection() {
    if (securityScanRender.securityDiagnosticCollection === undefined) {
        securityScanRender.securityDiagnosticCollection =
            vscode.languages.createDiagnosticCollection('Amazon Q Security Scan')
    }
    return securityScanRender.securityDiagnosticCollection
}

export function disposeSecurityDiagnostic(event: vscode.TextDocumentChangeEvent) {
    const uri = findDiagnosticUri(event.document.uri)
    if (!securityScanRender.initialized || !uri) {
        return
    }
    const currentSecurityDiagnostics = securityScanRender.securityDiagnosticCollection?.get(uri)
    const newSecurityDiagnostics: vscode.Diagnostic[] = []

    const { changedRange, changedText, lineOffset } = event.contentChanges.reduce(
        (acc, change) => ({
            changedRange: acc.changedRange.union(change.range),
            changedText: acc.changedText + change.text,
            lineOffset: acc.lineOffset + getLineOffset(change.range, change.text),
        }),
        {
            changedRange: event.contentChanges[0].range,
            changedText: '',
            lineOffset: 0,
        }
    )

    if (currentSecurityDiagnostics) {
        for (const issue of currentSecurityDiagnostics) {
            const intersection = changedRange.intersection(issue.range)
            if (
                issue.severity === vscode.DiagnosticSeverity.Warning &&
                intersection &&
                (/\S/.test(changedText) || changedText === '')
            ) {
                issue.severity = vscode.DiagnosticSeverity.Information
                issue.message = 'Re-scan to validate the fix: ' + issue.message
                issue.range = new vscode.Range(intersection.start, intersection.start)
            } else if (issue.range.start.line >= changedRange.end.line) {
                issue.range = new vscode.Range(
                    issue.range.start.line + lineOffset,
                    issue.range.start.character,
                    issue.range.end.line + lineOffset,
                    issue.range.end.character
                )
            }
            newSecurityDiagnostics.push(issue)
        }
    }
    securityScanRender.securityDiagnosticCollection?.set(uri, newSecurityDiagnostics)
}

export function getSecurityDiagnostics(uri: vscode.Uri): readonly vscode.Diagnostic[] | undefined {
    const diagnosticUri = findDiagnosticUri(uri)
    return diagnosticUri ? securityScanRender.securityDiagnosticCollection?.get(diagnosticUri) : undefined
}

function getLineOffset(range: vscode.Range, text: string) {
    const originLines = range.end.line - range.start.line + 1
    const changedLines = text.split('\n').length
    return changedLines - originLines
}

export function removeDiagnostic(uri: vscode.Uri, issue: CodeScanIssue) {
    const diagnosticUri = findDiagnosticUri(uri)
    const currentSecurityDiagnostics = diagnosticUri
        ? securityScanRender.securityDiagnosticCollection?.get(diagnosticUri)
        : undefined
    if (currentSecurityDiagnostics) {
        const newSecurityDiagnostics = currentSecurityDiagnostics.filter((diagnostic: SecurityDiagnostic) => {
            return diagnostic.findingId !== issue.findingId
        })
        securityScanRender.securityDiagnosticCollection?.set(diagnosticUri!, newSecurityDiagnostics)
    }
}

function findDiagnosticUri(uri: vscode.Uri): vscode.Uri | undefined {
    const collection = securityScanRender.securityDiagnosticCollection
    const indexedUri = diagnosticUrisByPath.get(getFilePathKey(uri.fsPath))
    if (indexedUri) {
        return indexedUri
    }

    if (collection?.has(uri)) {
        return uri
    }

    return undefined
}
