/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'assert'
import sinon from 'sinon'
import * as vscode from 'vscode'
import { AmazonQLspAuth } from '../../../../src/lsp/auth'
import { BaseLanguageClient } from 'vscode-languageclient'
import { AuthUtil } from 'aws-core-vscode/codewhisperer'
import { globals } from 'aws-core-vscode/shared'
import { getTestLogger, installFakeClock } from 'aws-core-vscode/test'

describe('AmazonQLspAuth', function () {
    describe('updateBearerToken', function () {
        it('makes request to LSP when token changes', async function () {
            // Note: this token will be encrypted
            let lastSentToken = {}
            const auth = new AmazonQLspAuth({
                sendRequest: (_method: string, param: any) => {
                    lastSentToken = param
                },
                info: (_message: string, _data: any) => {},
            } as BaseLanguageClient)

            await auth.updateBearerToken('firstToken')
            assert.notDeepStrictEqual(lastSentToken, {})
            const encryptedFirstToken = lastSentToken

            await auth.updateBearerToken('secondToken')
            assert.notDeepStrictEqual(lastSentToken, encryptedFirstToken)
            const encryptedSecondToken = lastSentToken

            await auth.updateBearerToken('secondToken')
            assert.deepStrictEqual(lastSentToken, encryptedSecondToken)
        })
    })

    describe('startTokenRefreshInterval', function () {
        const pollingTime = 10_000
        let clock: ReturnType<typeof installFakeClock>
        let auth: AmazonQLspAuth
        let interval: ReturnType<AmazonQLspAuth['startTokenRefreshInterval']>
        let getBearerToken: sinon.SinonStub
        let activeConnectionChanged: vscode.EventEmitter<void>
        let amazonQConnectionChanged: vscode.EventEmitter<void>
        let cacheFileCreated: vscode.EventEmitter<vscode.Uri>
        let cacheFileChanged: vscode.EventEmitter<vscode.Uri>
        /** Fake-clock times, in seconds, at which a refresh asked for the bearer token. */
        let attempts: number[]

        function failRefresh() {
            getBearerToken.callsFake(async () => {
                attempts.push(globals.clock.Date.now() / 1000)
                throw new Error('socket hang up')
            })
        }

        function passRefresh() {
            getBearerToken.callsFake(async () => {
                attempts.push(globals.clock.Date.now() / 1000)
                return 'token'
            })
        }

        function loggedEntries(level: 'info' | 'error', text: string) {
            return getTestLogger()
                .getLoggedEntries(level)
                .filter((entry): entry is string => typeof entry === 'string' && entry.includes(text))
        }

        beforeEach(function () {
            clock = installFakeClock()
            attempts = []
            getBearerToken = sinon.stub()
            activeConnectionChanged = new vscode.EventEmitter<void>()
            amazonQConnectionChanged = new vscode.EventEmitter<void>()
            cacheFileCreated = new vscode.EventEmitter<vscode.Uri>()
            cacheFileChanged = new vscode.EventEmitter<vscode.Uri>()
            const authUtil = {
                conn: { type: 'sso' },
                isConnectionValid: () => true,
                getBearerToken,
                auth: {
                    onDidChangeActiveConnection: activeConnectionChanged.event,
                    cacheWatcher: { onDidCreate: cacheFileCreated.event, onDidChange: cacheFileChanged.event },
                },
                secondaryAuth: { onDidChangeActiveConnection: amazonQConnectionChanged.event },
            } as unknown as AuthUtil
            auth = new AmazonQLspAuth({} as BaseLanguageClient, authUtil)
            sinon.stub(auth, 'updateBearerToken').resolves()
        })

        afterEach(function () {
            globals.clock.clearInterval(interval)
            clock.uninstall()
            sinon.restore()
            for (const emitter of [
                activeConnectionChanged,
                amazonQConnectionChanged,
                cacheFileCreated,
                cacheFileChanged,
            ]) {
                emitter.dispose()
            }
        })

        it('refreshes on every tick while refreshes succeed', async function () {
            passRefresh()
            interval = auth.startTokenRefreshInterval(pollingTime)

            await clock.tickAsync(60_000)

            assert.deepStrictEqual(attempts, [10, 20, 30, 40, 50, 60])
        })

        it('waits 20, 40, 80 and 160 seconds, then at most 300 seconds, while refreshes fail', async function () {
            failRefresh()
            interval = auth.startTokenRefreshInterval(pollingTime)

            await clock.tickAsync(1_210_000)

            assert.deepStrictEqual(attempts, [10, 30, 70, 150, 310, 610, 910, 1210])
        })

        it('logs each new wait once, a repeated error once, and the recovery once', async function () {
            failRefresh()
            interval = auth.startTokenRefreshInterval(pollingTime)
            await clock.tickAsync(1_210_000) // the last failure is at 1210 seconds; the next attempt is at 1510

            passRefresh()
            await clock.tickAsync(310_000)

            assert.deepStrictEqual(loggedEntries('info', 'Background token refresh'), [
                'amazonqLsp: Background token refresh failed, next attempt in 20s',
                'amazonqLsp: Background token refresh failed, next attempt in 40s',
                'amazonqLsp: Background token refresh failed, next attempt in 80s',
                'amazonqLsp: Background token refresh failed, next attempt in 160s',
                'amazonqLsp: Background token refresh failed, next attempt in 300s',
                'amazonqLsp: Background token refresh succeeded, next attempt in 10s',
            ])
            assert.deepStrictEqual(loggedEntries('error', 'Unable to update bearer token'), [
                'amazonqLsp: Unable to update bearer token: Error:socket hang up',
            ])
        })

        it('returns to the polling cadence after a refresh succeeds', async function () {
            failRefresh()
            interval = auth.startTokenRefreshInterval(pollingTime)
            await clock.tickAsync(70_000) // fails at 10, 30 and 70 seconds; the next attempt is at 150

            passRefresh()
            await clock.tickAsync(100_000)
            assert.deepStrictEqual(attempts, [10, 30, 70, 150, 160, 170])

            failRefresh()
            await clock.tickAsync(30_000)
            assert.deepStrictEqual(attempts, [10, 30, 70, 150, 160, 170, 180, 200], 'the wait starts again at 20s')
        })

        it('refreshes on the next tick after resetTokenRefreshBackoff()', async function () {
            failRefresh()
            interval = auth.startTokenRefreshInterval(pollingTime)
            await clock.tickAsync(75_000) // the next attempt is at 150 seconds

            auth.resetTokenRefreshBackoff()
            await clock.tickAsync(25_000)

            assert.deepStrictEqual(attempts, [10, 30, 70, 80, 100])
        })

        it('refreshes on the next tick after a connection change or an SSO cache write', async function () {
            const tokenFile = vscode.Uri.file('/sso/cache/token.json')
            failRefresh()
            interval = auth.startTokenRefreshInterval(pollingTime)
            const authWatch = auth.resetTokenRefreshBackoffOnAuthChange()
            await clock.tickAsync(75_000) // the next attempt is at 150 seconds

            // Each event lets the next tick refresh; that refresh fails and waits 20 seconds again.
            activeConnectionChanged.fire()
            await clock.tickAsync(10_000) // refreshes at 80
            amazonQConnectionChanged.fire()
            await clock.tickAsync(10_000) // refreshes at 90
            cacheFileChanged.fire(tokenFile)
            await clock.tickAsync(10_000) // refreshes at 100
            cacheFileCreated.fire(tokenFile)
            await clock.tickAsync(10_000) // refreshes at 110; the next attempt is at 130
            authWatch.dispose()
            activeConnectionChanged.fire()
            amazonQConnectionChanged.fire()
            cacheFileChanged.fire(tokenFile)
            cacheFileCreated.fire(tokenFile)
            await clock.tickAsync(10_000)

            assert.deepStrictEqual(attempts, [10, 30, 70, 80, 90, 100, 110])
        })

        it('refreshes on the next tick when a token is saved while a failing attempt runs', async function () {
            passRefresh()
            getBearerToken.onFirstCall().callsFake(async () => {
                attempts.push(globals.clock.Date.now() / 1000)
                await new Promise((resolve) => globals.clock.setTimeout(resolve, 25_000))
                throw new Error('connect ETIMEDOUT')
            })
            interval = auth.startTokenRefreshInterval(pollingTime)
            const authWatch = auth.resetTokenRefreshBackoffOnAuthChange()
            await clock.tickAsync(15_000) // the attempt at 10 seconds fails at 35

            cacheFileChanged.fire(vscode.Uri.file('/sso/cache/token.json'))
            await clock.tickAsync(25_000)
            authWatch.dispose()

            assert.deepStrictEqual(attempts, [10, 40])
        })

        it('refreshConnection(true) resets the backoff', async function () {
            failRefresh()
            interval = auth.startTokenRefreshInterval(pollingTime)
            await clock.tickAsync(75_000) // the next attempt is at 150 seconds

            await assert.rejects(auth.refreshConnection(true), /socket hang up/)
            await clock.tickAsync(5_000)

            assert.deepStrictEqual(attempts, [10, 30, 70, 75, 80])
        })

        it('refreshes on the next tick when the system clock moves back during a wait', async function () {
            failRefresh()
            interval = auth.startTokenRefreshInterval(pollingTime)
            await clock.tickAsync(15_000) // fails at 10 seconds; the next attempt is due at 30

            clock.setSystemTime(globals.clock.Date.now() - 3_600_000)
            await clock.tickAsync(5_000)

            assert.deepStrictEqual(attempts, [10, 20 - 3600])
        })

        it('does not start another attempt while one is still running', async function () {
            getBearerToken.callsFake(async () => {
                attempts.push(globals.clock.Date.now() / 1000)
                await new Promise((resolve) => globals.clock.setTimeout(resolve, 25_000))
                throw new Error('connect ETIMEDOUT')
            })
            interval = auth.startTokenRefreshInterval(pollingTime)

            // The attempt at 10 seconds fails at 35, so the next one may start at 55.
            await clock.tickAsync(60_000)

            assert.deepStrictEqual(attempts, [10, 60])
        })

        it('starts a new attempt when the running one has not settled after 5 minutes', async function () {
            passRefresh()
            getBearerToken.onFirstCall().callsFake(() => {
                attempts.push(globals.clock.Date.now() / 1000)
                return new Promise<string>(() => {})
            })
            interval = auth.startTokenRefreshInterval(pollingTime)

            await clock.tickAsync(320_000)

            assert.deepStrictEqual(attempts, [10, 310, 320])
        })
    })
})
