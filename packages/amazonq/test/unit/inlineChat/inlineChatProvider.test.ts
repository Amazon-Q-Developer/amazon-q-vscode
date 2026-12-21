/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert'
import { randomBytes } from 'crypto'
import * as sinon from 'sinon'
import * as vscode from 'vscode'
import { GenerateAssistantResponseCommandOutput, GenerateAssistantResponseRequest } from '@amzn/codewhisperer-streaming'
import { AuthUtil } from 'aws-core-vscode/codewhisperer'
import { ChatSession, PromptMessage } from 'aws-core-vscode/codewhispererChat'
import { toTextEditor } from 'aws-core-vscode/test'
import { InlineChatProvider } from '../../../src/inlineChat/provider/inlineChatProvider'
import {
    assertNoContentLogged,
    captureLogs,
    fakeLanguageClient,
    fileSentinel,
    findLog,
    promptSentinel,
    responseSentinel,
} from './inlineChatLogTestUtils'

function promptMessage(id: string): PromptMessage {
    return { message: promptSentinel, messageId: id, command: undefined, userIntent: undefined, tabID: id }
}

describe('InlineChatProvider logging', function () {
    let sandbox: sinon.SinonSandbox
    let logs: ReturnType<typeof captureLogs>

    beforeEach(async function () {
        sandbox = sinon.createSandbox()
        const editor = await toTextEditor(`const value = '${fileSentinel}'\n`, 'inlineChatProvider.ts')
        editor.selection = new vscode.Selection(0, 0, 0, editor.document.lineAt(0).text.length)
        logs = captureLogs()
    })

    afterEach(async function () {
        logs.restore()
        sandbox.restore()
        await vscode.commands.executeCommand('workbench.action.closeAllEditors')
    })

    it('LSP path logs ids and sizes, not the prompt or the response', async function () {
        const key = randomBytes(32)
        const body = `const value = '${responseSentinel}'`
        const lsp = fakeLanguageClient(key, { body, requestId: 'lsp-request-1' })
        const provider = new InlineChatProvider(lsp.client, key)

        const result = await provider.processPromptMessageLSP(promptMessage('message-1'))

        // The content really went through this path.
        assert.strictEqual(lsp.requests.length, 1)
        assert.strictEqual(lsp.requests[0].prompt.prompt, promptSentinel)
        assert.strictEqual(result.body, body)
        // Each log site still logs its metadata.
        assert.deepStrictEqual(findLog(logs.calls(), 'logger', 'info', 'inline chat: sending request'), [
            'message-1',
            promptSentinel.length,
        ])
        findLog(lsp.calls, 'client', 'info', `inline chat: response requestId=lsp-request-1 bodyLength=${body.length}`)
        assertNoContentLogged([...logs.calls(), ...lsp.calls])
    })

    it('local path logs sizes, not the request object', async function () {
        const key = randomBytes(32)
        const lsp = fakeLanguageClient(key, { body: '', requestId: 'unused' })
        const provider = new InlineChatProvider(lsp.client, key)
        sandbox
            .stub(AuthUtil.instance, 'getChatAuthState')
            .resolves({ codewhispererChat: 'connected', codewhispererCore: 'connected' } as any)
        const requests: GenerateAssistantResponseRequest[] = []
        sandbox.stub(ChatSession.prototype, 'chatSso').callsFake(async (request) => {
            requests.push(request)
            return { $metadata: { requestId: 'local-request-1' } } as GenerateAssistantResponseCommandOutput
        })

        const response = await provider.processPromptMessage(promptMessage('message-2'))

        // The content really went through this path.
        assert.strictEqual(response?.$metadata.requestId, 'local-request-1')
        assert.strictEqual(requests.length, 1)
        const userInput = requests[0].conversationState?.currentMessage?.userInputMessage
        assert.strictEqual(userInput?.content, promptSentinel)
        const fileText = userInput?.userInputMessageContext?.editorState?.document?.text ?? ''
        assert.ok(fileText.includes(fileSentinel), 'file text was not in the request')
        // The request debug line still logs its metadata.
        const args = findLog(logs.calls(), 'logger', 'debug', 'request from tab')
        assert.strictEqual(args[0], 'message-2')
        assert.strictEqual(args[2], 'typescript')
        assert.strictEqual(args[4], promptSentinel.length)
        assert.strictEqual(args[5], fileText.length)
        findLog(logs.calls(), 'logger', 'info', 'requestID: local-request-1')
        assertNoContentLogged(logs.calls())
    })
})
