/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert'
import * as jose from 'jose'
import * as sinon from 'sinon'
import { BaseLanguageClient } from 'vscode-languageclient'
import { inlineChatRequestType } from '@aws/language-server-runtimes/protocol'
import { InlineChatParams } from '@aws/language-server-runtimes-types'
import { getTestLogger } from 'aws-core-vscode/test'

export const samplePrompt = 'INLINE_CHAT_SAMPLE_PROMPT'
export const sampleFileText = 'INLINE_CHAT_SAMPLE_FILE_TEXT'
export const sampleAnswer = 'INLINE_CHAT_SAMPLE_ANSWER'
const sampleTexts = [samplePrompt, sampleFileText, sampleAnswer]

export interface LogCall {
    sink: 'logger' | 'client'
    level: string
    message: string
    args: unknown[]
}

/** Records every raw log call (any level) made through `getLogger()`. */
export function captureLogs(): { calls: () => LogCall[]; restore: () => void } {
    const spy = sinon.spy(getTestLogger(), 'sendToLog')
    return {
        calls: () =>
            spy.getCalls().map((c) => {
                const [level, message, ...meta] = c.args as [string, unknown, ...unknown[]]
                return { sink: 'logger', level, message: String(message), args: [message, ...meta] }
            }),
        restore: () => spy.restore(),
    }
}

/** Every sample string found anywhere in `value`, searching nested objects, arrays and errors. */
export function findSampleText(value: unknown, seen = new Set<unknown>()): string[] {
    if (typeof value === 'string') {
        return sampleTexts.filter((s) => value.includes(s))
    }
    if (value === null || typeof value !== 'object' || seen.has(value)) {
        return []
    }
    seen.add(value)
    const children = value instanceof Error ? [value.message, value.stack] : Object.values(value)
    return [...new Set(children.flatMap((c) => findSampleText(c, seen)))]
}

export function assertCompactLogs(calls: LogCall[]): void {
    const verbose = calls
        .map((c) => ({ sink: c.sink, level: c.level, message: c.message.slice(0, 80), found: findSampleText(c.args) }))
        .filter((c) => c.found.length > 0)
    assert.deepStrictEqual(verbose, [], 'inline chat log lines should hold ids and lengths only')
}

/** Finds the one log call whose message contains `text` and returns its arguments after the message. */
export function findLog(calls: LogCall[], sink: LogCall['sink'], level: string, text: string): unknown[] {
    const found = calls.filter((c) => c.sink === sink && c.level === level && c.message.includes(text))
    assert.strictEqual(found.length, 1, `expected one ${sink}.${level} log containing "${text}"`)
    return found[0].args.slice(1)
}

/**
 * A language client stand-in: decrypts the inline chat request with `key`, records it,
 * and answers with an encrypted result, the same way the language server does.
 */
export function fakeLanguageClient(
    key: Buffer,
    result: { body: string; requestId: string }
): { client: BaseLanguageClient; requests: InlineChatParams[]; calls: LogCall[] } {
    const requests: InlineChatParams[] = []
    const calls: LogCall[] = []
    const log =
        (level: string) =>
        (message: string, ...rest: unknown[]) =>
            calls.push({ sink: 'client', level, message: String(message), args: [message, ...rest] })
    const client = {
        sendRequest: async (method: string, request: { message: string }) => {
            assert.strictEqual(method, inlineChatRequestType.method)
            const { plaintext } = await jose.compactDecrypt(request.message, key)
            requests.push(JSON.parse(new TextDecoder().decode(plaintext)))
            return new jose.EncryptJWT({ ...result }).setProtectedHeader({ alg: 'dir', enc: 'A256GCM' }).encrypt(key)
        },
        info: log('info'),
        warn: log('warn'),
        error: log('error'),
        debug: log('debug'),
    }
    return { client: client as unknown as BaseLanguageClient, requests, calls }
}
