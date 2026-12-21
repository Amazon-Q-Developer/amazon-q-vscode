/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert'
import { randomBytes } from 'crypto'
import * as sinon from 'sinon'
import * as vscode from 'vscode'
import { GenerateAssistantResponseCommandOutput } from '@amzn/codewhisperer-streaming'
import { AuthUtil } from 'aws-core-vscode/codewhisperer'
import { ChatSession } from 'aws-core-vscode/codewhispererChat'
import { Experiments } from 'aws-core-vscode/shared'
import { toTextEditor } from 'aws-core-vscode/test'
import {
    InlineChatController,
    shouldEnableInlineDecisionShortcut,
} from '../../../src/inlineChat/controller/inlineChatController'
import { InlineTask, TaskState } from '../../../src/inlineChat/controller/inlineTask'
import { InlineChatTutorialAnnotation } from '../../../src/app/inline/tutorials/inlineChatTutorialAnnotation'
import {
    assertCompactLogs,
    captureLogs,
    fakeLanguageClient,
    sampleFileText,
    findLog,
    samplePrompt,
    sampleAnswer,
} from './inlineChatLogTestUtils'

function taskFor(uri: vscode.Uri, state: TaskState): Pick<InlineTask, 'state' | 'document'> {
    return {
        state,
        document: { uri } as vscode.TextDocument,
    }
}

function editorFor(uri: vscode.Uri): Pick<vscode.TextEditor, 'document'> {
    return { document: { uri } as vscode.TextDocument }
}

describe('inline chat decision shortcut focus', function () {
    const taskUri = vscode.Uri.parse('file:///tmp/task.ts')
    const otherUri = vscode.Uri.parse('file:///tmp/other.ts')

    it('enables the shortcut only when the waiting task document has focus', function () {
        const task = taskFor(taskUri, TaskState.WaitingForDecision)

        assert.strictEqual(shouldEnableInlineDecisionShortcut(task, editorFor(taskUri)), true)
        assert.strictEqual(shouldEnableInlineDecisionShortcut(task, editorFor(otherUri)), false)
        assert.strictEqual(shouldEnableInlineDecisionShortcut(task, undefined), false)
    })

    it('does not enable the shortcut for a non-waiting or missing task', function () {
        assert.strictEqual(
            shouldEnableInlineDecisionShortcut(taskFor(taskUri, TaskState.InProgress), editorFor(taskUri)),
            false
        )
        assert.strictEqual(shouldEnableInlineDecisionShortcut(undefined, editorFor(taskUri)), false)
    })
})

describe('inline chat query logging', function () {
    let sandbox: sinon.SinonSandbox
    let logs: ReturnType<typeof captureLogs>
    let context: vscode.ExtensionContext
    let showInputBox: sinon.SinonStub
    let showErrorMessage: sinon.SinonStub
    const responseText = `const value = '${sampleAnswer}'`

    beforeEach(async function () {
        sandbox = sinon.createSandbox()
        context = { subscriptions: [] as vscode.Disposable[] } as unknown as vscode.ExtensionContext
        const editor = await toTextEditor(`const value = '${sampleFileText}'\n`, 'inlineChatController.ts')
        editor.selection = new vscode.Selection(0, 0, 0, editor.document.lineAt(0).text.length)
        // Code in this package gets its own `vscode` API object, which the shared test window does
        // not replace, so stub the window calls the controller makes here.
        showInputBox = sandbox.stub(vscode.window, 'showInputBox').resolves(samplePrompt)
        showErrorMessage = sandbox.stub(vscode.window, 'showErrorMessage').resolves(undefined)
        // Code lens refresh is not under test; keep it independent of other providers in the test host.
        const executeCommand = sandbox.stub(vscode.commands, 'executeCommand')
        executeCommand.callThrough()
        executeCommand.withArgs('vscode.executeCodeLensProvider').resolves([])
        logs = captureLogs()
    })

    afterEach(async function () {
        logs.restore()
        sandbox.restore()
        vscode.Disposable.from(...context.subscriptions).dispose()
        await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor')
    })

    function newController(useLsp: boolean, client: ReturnType<typeof fakeLanguageClient>, key: Buffer) {
        // The controller picks its path in the constructor, so stub the experiment first.
        const experiment = sandbox.stub(Experiments.instance, 'get')
        experiment.callThrough()
        experiment.withArgs('amazonqLSPInlineChat').returns(useLsp)
        const annotation = {
            enable: () => {},
            disable: async () => {},
            hide: async () => {},
        } as unknown as InlineChatTutorialAnnotation
        return new InlineChatController(context, client.client, key, annotation)
    }

    function assertNoErrorShown() {
        assert.ok(showInputBox.calledOnce, 'the inline chat input box was not shown')
        assert.deepStrictEqual(
            showErrorMessage.getCalls().map((c) => c.args[0]),
            []
        )
        assert.deepStrictEqual(
            logs.calls().filter((c) => c.level === 'error'),
            []
        )
    }

    it('LSP path logs query length and request ids', async function () {
        const key = randomBytes(32)
        const lsp = fakeLanguageClient(key, { body: responseText, requestId: 'lsp-request-2' })
        const controller = newController(true, lsp, key)

        await controller.inlineQuickPick()

        assertNoErrorShown()
        assert.strictEqual(lsp.requests.length, 1)
        assert.strictEqual(lsp.requests[0].prompt.prompt, samplePrompt)
        assert.deepStrictEqual(findLog(logs.calls(), 'logger', 'info', 'inline chat: query length'), [
            samplePrompt.length,
        ])
        findLog(logs.calls(), 'logger', 'info', 'inline chat: sending request')
        findLog(
            lsp.calls,
            'client',
            'info',
            `inline chat: response requestId=lsp-request-2 bodyLength=${responseText.length}`
        )
        assertCompactLogs([...logs.calls(), ...lsp.calls])
        await controller.rejectAllChanges(undefined, false)
    })

    it('local path logs query length, request ids and lengths', async function () {
        const key = randomBytes(32)
        const lsp = fakeLanguageClient(key, { body: '', requestId: 'unused' })
        sandbox
            .stub(AuthUtil.instance, 'getChatAuthState')
            .resolves({ codewhispererChat: 'connected', codewhispererCore: 'connected' } as any)
        let streamDone = false
        const chatSso = sandbox.stub(ChatSession.prototype, 'chatSso').callsFake(async () => {
            return {
                $metadata: { requestId: 'local-request-2' },
                generateAssistantResponseResponse: (async function* () {
                    yield { assistantResponseEvent: { content: responseText } }
                    streamDone = true
                })(),
            } as unknown as GenerateAssistantResponseCommandOutput
        })
        const controller = newController(false, lsp, key)

        await controller.inlineQuickPick()

        assertNoErrorShown()
        assert.ok(chatSso.calledOnce)
        assert.strictEqual(
            chatSso.firstCall.args[0].conversationState?.currentMessage?.userInputMessage?.content,
            samplePrompt
        )
        assert.ok(streamDone, 'the response stream was not fully read')
        assert.deepStrictEqual(findLog(logs.calls(), 'logger', 'info', 'inline chat: query length'), [
            samplePrompt.length,
        ])
        findLog(logs.calls(), 'logger', 'debug', 'request from tab')
        assert.deepStrictEqual(findLog(logs.calls(), 'logger', 'info', 'inline chat: response requestId'), [
            'local-request-2',
            responseText.length,
        ])
        assertCompactLogs([...logs.calls(), ...lsp.calls])
        await controller.rejectAllChanges(undefined, false)
    })
})
