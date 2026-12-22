/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert'
import * as sinon from 'sinon'
import * as path from 'path'
import * as vscode from 'vscode'
import { existsSync, symlinkSync, unlinkSync } from 'fs' // eslint-disable-line no-restricted-imports
import { BaseLanguageClient } from 'vscode-languageclient'
import {
    AuthUtil,
    CodeWhispererConstants,
    displayFindingsDetectorName,
    disposeSecurityDiagnostic,
    getSecurityDiagnostics,
    SecurityIssueCodeActionProvider,
    SecurityIssueHoverProvider,
    SecurityIssueProvider,
    SecurityIssueTreeViewProvider,
    securityScanRender,
} from 'aws-core-vscode/codewhisperer'
import {
    describeChatMessageForLog,
    handleSecurityFindings,
    registerMessageListeners,
} from '../../../../../src/lsp/chat/messages'
import { AmazonQChatViewProvider } from '../../../../../src/lsp/chat/webviewProvider'
import { secondaryAuth, authConnection, AuthFollowUpType } from 'aws-core-vscode/amazonq'
import { AmazonQPromptSettings, messages } from 'aws-core-vscode/shared'
import { ResponseError, ShowDocumentParams, ShowDocumentRequest } from '@aws/language-server-runtimes/protocol'
import {
    createCodeActionContext,
    createCodeScanIssue,
    createTextDocumentChangeEvent,
    TestFolder,
} from 'aws-core-vscode/test'

describe('registerMessageListeners', () => {
    let languageClient: BaseLanguageClient
    let provider: AmazonQChatViewProvider
    let sandbox: sinon.SinonSandbox
    let messageHandler: (message: any) => void | Promise<void>
    let showDocumentHandler: (params: ShowDocumentParams) => Promise<ShowDocumentParams | ResponseError>
    let openExternalStub: sinon.SinonStub
    let errorStub: sinon.SinonStub
    let warnStub: sinon.SinonStub
    let infoStub: sinon.SinonStub

    beforeEach(() => {
        sandbox = sinon.createSandbox()
        errorStub = sandbox.stub()
        warnStub = sandbox.stub()
        infoStub = sandbox.stub()
        openExternalStub = sandbox.stub()

        const onRequestStub = sandbox.stub()
        languageClient = {
            info: infoStub,
            warn: warnStub,
            error: errorStub,
            sendNotification: sandbox.stub(),
            onRequest: onRequestStub,
            onNotification: sandbox.stub(),
        } as unknown as BaseLanguageClient

        provider = {
            webview: {
                onDidReceiveMessage: (callback: (message: any) => void | Promise<void>) => {
                    messageHandler = callback
                    return {
                        dispose: (): void => {},
                    }
                },
            },
        } as any

        registerMessageListeners(languageClient, provider, Buffer.from('test-key'), openExternalStub)
        const showDocumentRegistration = onRequestStub
            .getCalls()
            .find((call) => call.firstArg === ShowDocumentRequest.method)
        assert.ok(showDocumentRegistration, 'ShowDocument request handler must be registered')
        showDocumentHandler = showDocumentRegistration.args[1]
    })

    afterEach(() => {
        sandbox.restore()
    })

    describe('AUTH_FOLLOW_UP_CLICKED', () => {
        let mockAuthUtil: AuthUtil
        let deleteConnectionStub: sinon.SinonStub
        let reauthenticateStub: sinon.SinonStub

        const authFollowUpClickedCommand = 'authFollowUpClicked'

        interface TestCase {
            authType: AuthFollowUpType
            stubToReject: sinon.SinonStub
            errorMessage: string
        }

        const testFailure = async (testCase: TestCase) => {
            testCase.stubToReject.rejects(new Error())

            await messageHandler({
                command: authFollowUpClickedCommand,
                params: {
                    authFollowupType: testCase.authType,
                },
            })

            sinon.assert.calledOnce(errorStub)
            sinon.assert.calledWith(errorStub, sinon.match(testCase.errorMessage))
        }

        beforeEach(() => {
            deleteConnectionStub = sandbox.stub().resolves()
            reauthenticateStub = sandbox.stub().resolves()

            mockAuthUtil = {
                reauthenticate: reauthenticateStub,
                secondaryAuth: {
                    deleteConnection: deleteConnectionStub,
                } as unknown as secondaryAuth.SecondaryAuth<authConnection.Connection>,
            } as unknown as AuthUtil

            sandbox.replaceGetter(AuthUtil, 'instance', () => mockAuthUtil)
        })

        it('handles re-authentication request', async () => {
            await messageHandler({
                command: authFollowUpClickedCommand,
                params: {
                    authFollowupType: 're-auth',
                },
            })

            sinon.assert.calledOnce(reauthenticateStub)
            sinon.assert.notCalled(deleteConnectionStub)
        })

        it('handles full authentication request', async () => {
            await messageHandler({
                command: authFollowUpClickedCommand,
                params: {
                    authFollowupType: 'full-auth',
                },
            })

            sinon.assert.notCalled(reauthenticateStub)
            sinon.assert.calledOnce(deleteConnectionStub)
        })

        it('logs error if re-authentication fails', async () => {
            await testFailure({
                authType: 're-auth',
                stubToReject: reauthenticateStub,
                errorMessage: 'Failed to re-authenticate',
            })
        })

        it('logs error if full authentication fails', async () => {
            await testFailure({
                authType: 'full-auth',
                stubToReject: deleteConnectionStub,
                errorMessage: 'Failed to authenticate',
            })
        })
    })

    describe('COPY_TO_CLIPBOARD', () => {
        let copyToClipboardStub: sinon.SinonStub
        const testCode = 'test'
        const copyMessage = {
            command: 'copyToClipboard',
            params: {
                code: testCode,
            },
        }

        beforeEach(() => {
            copyToClipboardStub = sandbox.stub().resolves()
            sandbox.stub(messages, 'copyToClipboard').get(() => copyToClipboardStub)
        })

        it('successfully copies code to clipboard', async () => {
            await messageHandler(copyMessage)

            sinon.assert.calledWith(copyToClipboardStub, testCode)
        })

        it('handles clipboard copy failure', async () => {
            const errorMessage = 'Failed to copy'
            copyToClipboardStub.rejects(new Error(errorMessage))

            await messageHandler(copyMessage)

            sinon.assert.calledWith(errorStub, `[VSCode Client] Failed to copy to clipboard: ${errorMessage}`)
        })
    })

    describe('CHAT_PROMPT_OPTION_ACKNOWLEDGED', () => {
        let disablePromptStub: sinon.SinonStub

        beforeEach(() => {
            disablePromptStub = sandbox.stub().resolves()
            sandbox.replaceGetter(AmazonQPromptSettings, 'instance', () => {
                return {
                    disablePrompt: disablePromptStub,
                } as unknown as AmazonQPromptSettings
            })
        })

        it('persists the pair programming acknowledgement', async () => {
            await messageHandler({
                command: 'chatPromptOptionAcknowledged',
                params: {
                    messageId: 'programmerModeCardId',
                },
            })

            sinon.assert.calledOnceWithExactly(disablePromptStub, 'amazonQChatPairProgramming')
        })

        it('persists the deprecation notice acknowledgement separately', async () => {
            await messageHandler({
                command: 'chatPromptOptionAcknowledged',
                params: {
                    messageId: 'client-deprecation-notice',
                },
            })

            sinon.assert.calledOnceWithExactly(disablePromptStub, 'amazonQChatDeprecationNotice')
        })
    })

    describe('ShowDocumentRequest external links', () => {
        for (const uri of [
            'vscode://attacker.extension/x',
            'file://evil-host/share/x',
            'file:///tmp/payload.sh',
            'command:workbench.action.terminal.new',
            'ms-appinstaller:?source=https://example.com/app',
            'javascript:alert(1)',
        ]) {
            it(`rejects ${uri} without opening it`, async () => {
                const result = await showDocumentHandler({ uri, external: true })

                assert.ok(result instanceof ResponseError)
                sinon.assert.notCalled(openExternalStub)
            })
        }

        it('opens an https OAuth URL with its original encoding', async () => {
            const params = {
                uri:
                    'https://auth.example.com/authorize?client_id=client-1&code_challenge=challenge-1' +
                    '&redirect_uri=https%3A%2F%2Flocalhost%2Fcallback&scope=openid&state=state-1',
                external: true,
            }
            openExternalStub.resolves(true)

            const result = await showDocumentHandler(params)

            assert.deepStrictEqual(result, params)
            sinon.assert.calledOnce(openExternalStub)
            assert.strictEqual(openExternalStub.firstCall.args[0], params.uri)
        })

        it('falls back to the validated URI object when the string workaround fails', async () => {
            const params = { uri: 'https://example.com/path?client_id=client-1&state=state-1', external: true }
            openExternalStub.onFirstCall().rejects(new Error('string form unsupported'))
            openExternalStub.onSecondCall().resolves(true)

            const result = await showDocumentHandler(params)

            assert.deepStrictEqual(result, params)
            sinon.assert.calledTwice(openExternalStub)
            assert.strictEqual(openExternalStub.firstCall.args[0], params.uri)
            assert.strictEqual(openExternalStub.secondCall.args[0].scheme, 'https')
        })

        it('reports an error when the link is not opened', async () => {
            openExternalStub.resolves(false)

            const result = await showDocumentHandler({ uri: 'https://example.com/path', external: true })

            assert.ok(result instanceof ResponseError)
            sinon.assert.calledOnce(openExternalStub)
        })
    })

    describe('handleSecurityFindings', () => {
        let outsideFolder: TestFolder
        let workspacePath: string
        let symlinkPath: string
        let focusStub: sinon.SinonStub
        let showWarningMessageStub: sinon.SinonStub

        beforeEach(async () => {
            outsideFolder = await TestFolder.create()
            assert.ok(vscode.workspace.workspaceFolders)
            workspacePath = vscode.workspace.workspaceFolders[0].uri.fsPath
            symlinkPath = path.join(workspacePath, 'security-finding-outside-link.py')
            SecurityIssueProvider.instance.issues = []
            SecurityIssueProvider.instance.ignoredFindingsCount = 0
            securityScanRender.securityDiagnosticCollection?.clear()
            focusStub = sandbox.stub(SecurityIssueTreeViewProvider, 'focus')
            showWarningMessageStub = sandbox.stub(vscode.window, 'showWarningMessage')
        })

        afterEach(() => {
            SecurityIssueProvider.instance.issues = []
            SecurityIssueProvider.instance.ignoredFindingsCount = 0
            securityScanRender.securityDiagnosticCollection?.clear()
            if (existsSync(symlinkPath)) {
                unlinkSync(symlinkPath)
            }
        })

        const createFindingsMessage = (
            filePath: string,
            suffix: string,
            issue: unknown = createCodeScanIssue({ startLine: 0, endLine: 1 })
        ) => ({
            additionalMessages: [
                {
                    messageId: `test${suffix}`,
                    body: JSON.stringify([
                        {
                            filePath,
                            issues: [issue],
                        },
                    ]),
                },
            ],
        })

        for (const suffix of [
            CodeWhispererConstants.codeReviewFindingsSuffix,
            CodeWhispererConstants.displayFindingsSuffix,
        ]) {
            it(`renders ${suffix} findings for a file in the workspace`, async () => {
                const filePath = path.join(workspacePath, 'python3.7-plain-sam-app', 'hello_world', 'app.py')

                await handleSecurityFindings(createFindingsMessage(filePath, suffix), languageClient)

                assert.strictEqual(SecurityIssueProvider.instance.issues.length, 1)
                assert.strictEqual(SecurityIssueProvider.instance.issues[0].filePath, filePath)
                assert.strictEqual(SecurityIssueProvider.instance.issues[0].issues[0].codeAnalysisScope, 'AGENTIC')
                sinon.assert.calledOnce(focusStub)
            })

            it(`accepts the ${suffix} issue shape sent by the language server`, async () => {
                const filePath = path.join(workspacePath, 'python3.7-plain-sam-app', 'hello_world', 'app.py')
                const issue = {
                    ...createCodeScanIssue({ startLine: 0, endLine: 1 }),
                    filePath,
                    findingContext: 'CodeDiff',
                }

                await handleSecurityFindings(createFindingsMessage(filePath, suffix, issue), languageClient)

                assert.strictEqual(SecurityIssueProvider.instance.issues.length, 1)
                assert.strictEqual(SecurityIssueProvider.instance.issues[0].issues.length, 1)
                assert.strictEqual(SecurityIssueProvider.instance.issues[0].issues[0].findingContext, 'CodeDiff')
                sinon.assert.notCalled(infoStub)
            })
        }

        it('normalizes string suggested fixes from the agentic tools', async () => {
            const filePath = path.join(workspacePath, 'python3.7-plain-sam-app', 'hello_world', 'app.py')
            const issue = {
                ...createCodeScanIssue({ startLine: 0, endLine: 1 }),
                suggestedFixes: ['Use a safer API'],
            }

            await handleSecurityFindings(
                createFindingsMessage(filePath, CodeWhispererConstants.displayFindingsSuffix, issue),
                languageClient
            )

            assert.deepStrictEqual(SecurityIssueProvider.instance.issues[0].issues[0].suggestedFixes, [
                { description: 'Use a safer API' },
            ])
        })

        it('keeps valid findings when another finding is malformed', async () => {
            const filePath = path.join(workspacePath, 'python3.7-plain-sam-app', 'hello_world', 'app.py')
            const message = {
                additionalMessages: [
                    {
                        messageId: `test${CodeWhispererConstants.displayFindingsSuffix}`,
                        body: JSON.stringify([
                            {
                                filePath,
                                issues: [
                                    createCodeScanIssue({ findingId: 'valid' }),
                                    { ...createCodeScanIssue({ findingId: 'malformed' }), startLine: '0' },
                                ],
                            },
                        ]),
                    },
                ],
            }

            await handleSecurityFindings(message, languageClient)

            assert.deepStrictEqual(
                SecurityIssueProvider.instance.issues[0].issues.map((issue) => issue.findingId),
                ['valid']
            )
            sinon.assert.calledOnce(warnStub)
            sinon.assert.notCalled(infoStub)
            sinon.assert.calledOnce(focusStub)
        })

        it('accepts null optional objects and preserves validated fix references', async () => {
            const filePath = path.join(workspacePath, 'python3.7-plain-sam-app', 'hello_world', 'app.py')
            const nullValue = JSON.parse('null') as unknown
            const issue = {
                startLine: 0,
                endLine: 1,
                title: 'Minimal finding',
                findingId: 'minimal-finding',
                severity: 'High',
                description: nullValue,
                recommendation: nullValue,
                relatedVulnerabilities: nullValue,
                autoDetected: nullValue,
                suggestedFixes: [
                    {
                        code: 'patch',
                        references: [
                            {
                                licenseName: 'MIT',
                                repository: 'example/repository',
                                url: 'https://example.invalid/reference',
                                recommendationContentSpan: { start: 0, end: 5 },
                                extra: 'ignored',
                            },
                        ],
                        extra: 'ignored',
                    },
                ],
                unexpectedTarget: '/tmp/other.py',
            }

            await handleSecurityFindings(
                createFindingsMessage(filePath, CodeWhispererConstants.displayFindingsSuffix, issue),
                languageClient
            )

            assert.strictEqual(SecurityIssueProvider.instance.issues.length, 1)
            assert.deepStrictEqual(SecurityIssueProvider.instance.issues[0].issues[0].description, {
                text: '',
                markdown: '',
            })
            assert.deepStrictEqual(SecurityIssueProvider.instance.issues[0].issues[0].suggestedFixes, [
                {
                    description: '',
                    code: 'patch',
                    references: [
                        {
                            licenseName: 'MIT',
                            repository: 'example/repository',
                            url: 'https://example.invalid/reference',
                            recommendationContentSpan: { start: 0, end: 5 },
                        },
                    ],
                },
            ])
            sinon.assert.notCalled(infoStub)
            sinon.assert.calledOnce(focusStub)
        })

        it('accepts a zero-length finding at the end of the document', async () => {
            const filePath = path.join(workspacePath, 'python3.7-plain-sam-app', 'hello_world', 'app.py')
            const document = await vscode.workspace.openTextDocument(filePath)
            const message = {
                additionalMessages: [
                    {
                        messageId: `test${CodeWhispererConstants.displayFindingsSuffix}`,
                        body: JSON.stringify([
                            {
                                filePath,
                                issues: [
                                    createCodeScanIssue({ findingId: 'valid', startLine: 0, endLine: 1 }),
                                    createCodeScanIssue({
                                        findingId: 'end-of-document',
                                        startLine: document.lineCount,
                                        endLine: document.lineCount,
                                    }),
                                ],
                            },
                        ]),
                    },
                ],
            }

            await handleSecurityFindings(message, languageClient)

            assert.deepStrictEqual(
                SecurityIssueProvider.instance.issues[0].issues.map((issue) => issue.findingId),
                ['valid', 'end-of-document']
            )
            assert.strictEqual(SecurityIssueProvider.instance.ignoredFindingsCount, 0)
            sinon.assert.calledOnce(focusStub)
        })

        it('keeps valid findings when another finding is past the end of the document', async () => {
            const filePath = path.join(workspacePath, 'python3.7-plain-sam-app', 'hello_world', 'app.py')
            const document = await vscode.workspace.openTextDocument(filePath)
            const message = {
                additionalMessages: [
                    {
                        messageId: `test${CodeWhispererConstants.displayFindingsSuffix}`,
                        body: JSON.stringify([
                            {
                                filePath,
                                issues: [
                                    createCodeScanIssue({ findingId: 'valid', startLine: 0, endLine: 1 }),
                                    createCodeScanIssue({
                                        findingId: 'past-end',
                                        startLine: document.lineCount + 1,
                                        endLine: document.lineCount + 1,
                                    }),
                                ],
                            },
                        ]),
                    },
                ],
            }

            await handleSecurityFindings(message, languageClient)

            assert.deepStrictEqual(
                SecurityIssueProvider.instance.issues[0].issues.map((issue) => issue.findingId),
                ['valid']
            )
            sinon.assert.calledOnce(warnStub)
            sinon.assert.calledOnce(focusStub)
        })

        it('resets ignored findings and focuses the tree for an empty findings message', async () => {
            SecurityIssueProvider.instance.ignoredFindingsCount = 3
            const message = {
                additionalMessages: [
                    {
                        messageId: `test${CodeWhispererConstants.displayFindingsSuffix}`,
                        body: '[]',
                    },
                ],
            }

            await handleSecurityFindings(message, languageClient)

            assert.strictEqual(SecurityIssueProvider.instance.ignoredFindingsCount, 0)
            sinon.assert.calledOnce(focusStub)
        })

        it('clears stale display findings when a file has an empty issues list', async () => {
            const filePath = path.join(workspacePath, 'python3.7-plain-sam-app', 'hello_world', 'app.py')
            SecurityIssueProvider.instance.issues = [
                {
                    filePath,
                    issues: [
                        createCodeScanIssue({
                            findingId: 'stale-display-finding',
                            detectorName: displayFindingsDetectorName,
                        }),
                    ],
                },
            ]
            const message = {
                additionalMessages: [
                    {
                        messageId: `test${CodeWhispererConstants.displayFindingsSuffix}`,
                        body: JSON.stringify([{ filePath, issues: [] }]),
                    },
                ],
            }

            await handleSecurityFindings(message, languageClient)

            assert.deepStrictEqual(SecurityIssueProvider.instance.issues[0].issues, [])
            assert.deepStrictEqual(getSecurityDiagnostics(vscode.Uri.file(filePath)), [])
            sinon.assert.calledOnce(focusStub)
        })

        it('renders valid findings and counts skipped files without opening them', async () => {
            const validFilePath = path.join(workspacePath, 'python3.7-plain-sam-app', 'hello_world', 'app.py')
            const outsideFilePath = await outsideFolder.write('outside.py', 'print("outside")')
            const openTextDocumentSpy = sandbox.spy(vscode.workspace, 'openTextDocument')
            const message = {
                additionalMessages: [
                    {
                        messageId: `test${CodeWhispererConstants.displayFindingsSuffix}`,
                        body: JSON.stringify([
                            { filePath: validFilePath, issues: [createCodeScanIssue({ findingId: 'valid' })] },
                            { filePath: outsideFilePath, issues: [createCodeScanIssue({ findingId: 'outside' })] },
                        ]),
                    },
                ],
            }

            await handleSecurityFindings(message, languageClient)

            assert.deepStrictEqual(
                SecurityIssueProvider.instance.issues.flatMap(({ issues }) => issues.map((issue) => issue.findingId)),
                ['valid']
            )
            assert.strictEqual(SecurityIssueProvider.instance.ignoredFindingsCount, 1)
            assert.ok(!openTextDocumentSpy.getCalls().some((call) => call.firstArg === outsideFilePath))
            sinon.assert.calledOnce(focusStub)
        })

        it('drops findings for a file outside the workspace', async () => {
            const filePath = await outsideFolder.write('outside.py', 'print("outside")')

            await handleSecurityFindings(
                createFindingsMessage(filePath, CodeWhispererConstants.displayFindingsSuffix),
                languageClient
            )

            assert.deepStrictEqual(SecurityIssueProvider.instance.issues, [])
            assert.strictEqual(SecurityIssueProvider.instance.ignoredFindingsCount, 1)
            sinon.assert.calledOnce(warnStub)
            sinon.assert.calledOnceWithExactly(
                showWarningMessageStub,
                '1 Amazon Q security finding was ignored because the target file is outside the open workspace.'
            )
            sinon.assert.calledOnce(focusStub)
        })

        it('drops findings whose traversal resolves outside the workspace', async function () {
            const outsideFilePath = await outsideFolder.write('traversal.py', 'print("outside")')
            const relativePath = path.relative(workspacePath, outsideFilePath)
            if (path.isAbsolute(relativePath)) {
                this.skip()
            }
            const traversalPath = `${workspacePath}${path.sep}${relativePath}`

            await handleSecurityFindings(
                createFindingsMessage(traversalPath, CodeWhispererConstants.displayFindingsSuffix),
                languageClient
            )

            assert.deepStrictEqual(SecurityIssueProvider.instance.issues, [])
            assert.strictEqual(SecurityIssueProvider.instance.ignoredFindingsCount, 1)
            sinon.assert.calledOnce(warnStub)
            sinon.assert.calledOnce(focusStub)
        })

        it('drops findings for a workspace symlink that resolves outside the workspace', async function () {
            if (process.platform === 'win32') {
                this.skip()
            }

            const outsideFilePath = await outsideFolder.write('outside.py', 'print("outside")')
            symlinkSync(outsideFilePath, symlinkPath)

            await handleSecurityFindings(
                createFindingsMessage(symlinkPath, CodeWhispererConstants.codeReviewFindingsSuffix),
                languageClient
            )

            assert.deepStrictEqual(SecurityIssueProvider.instance.issues, [])
            assert.strictEqual(SecurityIssueProvider.instance.ignoredFindingsCount, 1)
            sinon.assert.calledOnce(warnStub)
            sinon.assert.calledOnce(focusStub)
        })

        it('keeps findings attached when the workspace is opened through a symlink', async function () {
            if (process.platform === 'win32') {
                this.skip()
            }

            const linkedWorkspacePath = outsideFolder.pathFrom('linked-workspace')
            symlinkSync(workspacePath, linkedWorkspacePath, 'dir')
            sandbox.stub(vscode.workspace, 'workspaceFolders').get(() => [
                {
                    uri: vscode.Uri.file(linkedWorkspacePath),
                    name: 'linked-workspace',
                    index: 0,
                },
            ])
            const filePath = path.join(linkedWorkspacePath, 'python3.7-plain-sam-app', 'hello_world', 'app.py')

            await handleSecurityFindings(
                createFindingsMessage(filePath, CodeWhispererConstants.displayFindingsSuffix),
                languageClient
            )

            const document = await vscode.workspace.openTextDocument(filePath)
            const hover = new SecurityIssueHoverProvider().provideHover(
                document,
                new vscode.Position(0, 0),
                new vscode.CancellationTokenSource().token
            )
            assert.strictEqual(
                hover.contents.length,
                1,
                `stored path: ${SecurityIssueProvider.instance.issues[0]?.filePath}; aliases: ${SecurityIssueProvider.instance.issues[0]?.filePathAliases?.join(', ')}; document path: ${document.fileName}`
            )

            const codeActions = new SecurityIssueCodeActionProvider().provideCodeActions(
                document,
                new vscode.Range(0, 0, 0, 0),
                createCodeActionContext(),
                new vscode.CancellationTokenSource().token
            )
            assert.strictEqual(codeActions.length, 5)

            const changeEvent = createTextDocumentChangeEvent(document, new vscode.Range(0, 0, 0, 0), 'changed')
            const diagnosticsBeforeChange = getSecurityDiagnostics(document.uri)
            assert.strictEqual(
                diagnosticsBeforeChange?.length,
                1,
                diagnosticsBeforeChange
                    ?.map(
                        (diagnostic) =>
                            `${diagnostic.message}:${diagnostic.range.start.line}-${diagnostic.range.end.line}`
                    )
                    .join(', ')
            )
            disposeSecurityDiagnostic(changeEvent)
            assert.strictEqual(
                getSecurityDiagnostics(document.uri)?.[0].severity,
                vscode.DiagnosticSeverity.Information
            )

            SecurityIssueProvider.instance.handleDocumentChange(changeEvent)
            assert.strictEqual(SecurityIssueProvider.instance.issues[0].issues.length, 0)
            sinon.assert.calledOnce(focusStub)
        })

        it('keeps findings attached when the drive-letter casing differs on Windows', async function () {
            if (process.platform !== 'win32') {
                this.skip()
            }

            const filePath = path.join(workspacePath, 'python3.7-plain-sam-app', 'hello_world', 'app.py')
            assert.match(filePath, /^[A-Za-z]:[\\/]/)
            const findingPath = filePath.replace(/^([A-Za-z]):/, (_, driveLetter: string) => {
                const oppositeCase =
                    driveLetter === driveLetter.toLowerCase() ? driveLetter.toUpperCase() : driveLetter.toLowerCase()
                return `${oppositeCase}:`
            })
            assert.notStrictEqual(findingPath, filePath)

            await handleSecurityFindings(
                createFindingsMessage(findingPath, CodeWhispererConstants.displayFindingsSuffix),
                languageClient
            )

            const document = await vscode.workspace.openTextDocument(filePath)
            assert.strictEqual(SecurityIssueProvider.instance.issues[0].filePath, filePath)

            const hover = new SecurityIssueHoverProvider().provideHover(
                document,
                new vscode.Position(0, 0),
                new vscode.CancellationTokenSource().token
            )
            assert.strictEqual(hover.contents.length, 1)

            const codeActions = new SecurityIssueCodeActionProvider().provideCodeActions(
                document,
                new vscode.Range(0, 0, 0, 0),
                createCodeActionContext(),
                new vscode.CancellationTokenSource().token
            )
            assert.strictEqual(codeActions.length, 5)

            const changeEvent = createTextDocumentChangeEvent(document, new vscode.Range(0, 0, 0, 0), 'changed')
            assert.strictEqual(getSecurityDiagnostics(document.uri)?.length, 1)
            disposeSecurityDiagnostic(changeEvent)
            assert.strictEqual(
                getSecurityDiagnostics(document.uri)?.[0].severity,
                vscode.DiagnosticSeverity.Information
            )

            SecurityIssueProvider.instance.handleDocumentChange(changeEvent)
            assert.strictEqual(SecurityIssueProvider.instance.issues[0].issues.length, 0)
            sinon.assert.calledOnce(focusStub)
        })
    })

    describe('logging MCP server clicks', () => {
        const mcpClick = () => ({
            command: 'aws/chat/mcpServerClick',
            params: {
                id: 'save-mcp',
                title: 'docs-server',
                optionsValues: {
                    name: 'docs-server',
                    transport: 'stdio',
                    command: 'npx',
                    args: [
                        { arg_key: '-y' },
                        { arg_key: '@docs/server' },
                        { arg_key: '--api-key=arg-value-345' },
                        { arg_key: '--token arg-value-567' },
                        { arg_key: '' },
                    ],
                    url: 'https://mcp.example.com/path-key-678/mcp?token=query-value-901',
                    timeout: '60',
                    scope: 'global',
                    env_variables: [{ env_var_name: 'API_TOKEN', env_var_value: 'env-value-123' }],
                    headers: [{ key: 'Authorization', value: 'Bearer header-value-456' }],
                    additional_env_variables: [{ env_var_name: 'EXTRA_TOKEN', env_var_value: 'env-value-789' }],
                    additional_headers: [{ key: 'X-Api-Key', value: 'header-value-012' }],
                    future_field: 'future-value-234',
                },
            },
        })

        it('logs MCP form values only for fields that do not hold tokens', async () => {
            const sendRequestStub = sandbox.stub().resolves({})
            ;(languageClient as any).sendRequest = sendRequestStub
            ;(provider.webview as any).postMessage = sandbox.stub().resolves(true)
            const message = mcpClick()

            await messageHandler(message)

            const logged = (languageClient.info as sinon.SinonStub)
                .getCalls()
                .map((c) => String(c.args[0]))
                .join('\n')
            for (const value of [
                'env-value-123',
                'header-value-456',
                'env-value-789',
                'header-value-012',
                'arg-value-345',
                'arg-value-567',
                'path-key-678',
                'query-value-901',
                'future-value-234',
            ]) {
                assert.ok(!logged.includes(value), `log contains ${value}`)
            }
            assert.ok(logged.includes('"env_variables":["API_TOKEN"]'))
            assert.ok(logged.includes('"headers":["Authorization"]'))
            assert.ok(logged.includes('"additional_env_variables":["EXTRA_TOKEN"]'))
            assert.ok(logged.includes('"additional_headers":["X-Api-Key"]'))
            assert.ok(logged.includes('"name":"docs-server","transport":"stdio","command":"npx"'))
            assert.ok(logged.includes('"args":"-y --api-key (2 values hidden)"'))
            assert.ok(logged.includes('"url":"https://mcp.example.com"'))
            assert.ok(logged.includes('"future_field":"(hidden)"'))

            // The language server still receives the values
            sinon.assert.calledWith(sendRequestStub, 'aws/chat/mcpServerClick', sinon.match(mcpClick().params))
            assert.deepStrictEqual(message, mcpClick())
        })

        it('logs other messages unchanged', () => {
            const message = { command: 'aws/chat/sendChatPrompt', params: { tabId: 't', prompt: { prompt: 'hi' } } }
            assert.strictEqual(describeChatMessageForLog(message), message)
        })

        it('logs an MCP click without form values unchanged', () => {
            const message = { command: 'aws/chat/mcpServerClick', params: { id: 'open-mcp-server', title: 'docs' } }
            assert.strictEqual(describeChatMessageForLog(message), message)
        })

        it('hides list fields that are not lists and values of unknown fields', () => {
            const logged = describeChatMessageForLog({
                command: 'aws/chat/mcpServerClick',
                params: {
                    id: 'save-mcp',
                    optionsValues: {
                        env_variables: 'A=v',
                        headers: 'Authorization: v',
                        args: '--api-key v',
                        url: 42,
                        extra: 'v',
                        nested: { token: 'v' },
                    },
                },
            })
            assert.deepStrictEqual(logged.params.optionsValues, {
                env_variables: '(hidden)',
                headers: '(hidden)',
                args: '(hidden)',
                url: '(invalid URL)',
                extra: '(hidden)',
                nested: '(hidden)',
            })
        })

        it('keeps flag names and tool permission choices', () => {
            const logged = describeChatMessageForLog({
                command: 'aws/chat/mcpServerClick',
                params: {
                    id: 'mcp-permission-change',
                    optionsValues: {
                        args: [
                            { arg_key: '-pvalue' },
                            { arg_key: '-' },
                            { arg_key: '--' },
                            { arg_key: '-v' },
                            { arg_key: '--token:arg-value-890' },
                            { arg_key: '' },
                        ],
                        search: 'alwaysAllow',
                        fetch: 'deny',
                        read: 'ask',
                    },
                },
            })
            assert.deepStrictEqual(logged.params.optionsValues, {
                args: '-- -v (3 values hidden)',
                search: 'alwaysAllow',
                fetch: 'deny',
                read: 'ask',
            })
        })
    })
})
