/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'assert'
import sinon from 'sinon'
import * as vscode from 'vscode'
import { createRequire } from 'module'
import { AmazonQLspAuth } from '../../../../src/lsp/auth'
import { BaseLanguageClient } from 'vscode-languageclient'
import { AuthUtil, amazonQScopes } from 'aws-core-vscode/codewhisperer'
import { globals } from 'aws-core-vscode/shared'
import { createSsoProfile, createTestAuth, getTestLogger, getTestWindow, installFakeClock } from 'aws-core-vscode/test'

function loggedEntries(level: 'info' | 'error', text: string) {
    return getTestLogger()
        .getLoggedEntries(level)
        .filter((entry): entry is string => typeof entry === 'string' && entry.includes(text))
}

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
        let authUtil: AuthUtil
        let auth: AmazonQLspAuth
        let interval: ReturnType<AmazonQLspAuth['startTokenRefreshInterval']>
        let getBearerToken: sinon.SinonStub
        let updateBearerToken: sinon.SinonStub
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

        /** Makes the first refresh take 25 seconds and then settle with `result`. */
        function slowFirstRefresh(result: () => string) {
            getBearerToken.onFirstCall().callsFake(async () => {
                attempts.push(globals.clock.Date.now() / 1000)
                await new Promise((resolve) => globals.clock.setTimeout(resolve, 25_000))
                return result()
            })
        }

        beforeEach(function () {
            clock = installFakeClock()
            attempts = []
            getBearerToken = sinon.stub()
            activeConnectionChanged = new vscode.EventEmitter<void>()
            amazonQConnectionChanged = new vscode.EventEmitter<void>()
            cacheFileCreated = new vscode.EventEmitter<vscode.Uri>()
            cacheFileChanged = new vscode.EventEmitter<vscode.Uri>()
            authUtil = {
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
            updateBearerToken = sinon.stub(auth, 'updateBearerToken').resolves()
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

        it('counts each wait from the start of the failed attempt, and logs the time left until the next attempt', async function () {
            getBearerToken.callsFake(async () => {
                attempts.push(globals.clock.Date.now() / 1000)
                await new Promise((resolve) => globals.clock.setTimeout(resolve, 7_000))
                throw new Error('connect ETIMEDOUT')
            })
            interval = auth.startTokenRefreshInterval(pollingTime)

            await clock.tickAsync(610_000)
            assert.deepStrictEqual(attempts, [10, 30, 70, 150, 310, 610])

            getBearerToken.callsFake(async () => {
                attempts.push(globals.clock.Date.now() / 1000)
                await new Promise((resolve) => globals.clock.setTimeout(resolve, 4_000))
                return 'token'
            })
            await clock.tickAsync(310_000) // the attempt at 910 seconds succeeds at 914

            // Each attempt fails 7 seconds after it starts, so 7 seconds of its wait have passed.
            assert.deepStrictEqual(loggedEntries('info', 'Background token refresh'), [
                'amazonqLsp: Background token refresh failed, next attempt in 13s',
                'amazonqLsp: Background token refresh failed, next attempt in 33s',
                'amazonqLsp: Background token refresh failed, next attempt in 73s',
                'amazonqLsp: Background token refresh failed, next attempt in 153s',
                'amazonqLsp: Background token refresh failed, next attempt in 293s',
                'amazonqLsp: Background token refresh succeeded, next attempt in 6s',
            ])
        })

        it('starts the attempt due at the end of a wait when that tick reads the clock a few ms early', async function () {
            failRefresh()
            interval = auth.startTokenRefreshInterval(pollingTime)
            await clock.tickAsync(15_000) // fails at 10 seconds; the next attempt is due at 30

            clock.setSystemTime(globals.clock.Date.now() - 2) // later ticks read the clock 2 ms early
            await clock.tickAsync(15_000)

            assert.deepStrictEqual(attempts, [10, 29.998])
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

        it('keeps the polling cadence when sending the token to the language server fails', async function () {
            passRefresh()
            getBearerToken.onFirstCall().callsFake(async () => {
                attempts.push(globals.clock.Date.now() / 1000)
                throw new Error('socket hang up')
            })
            updateBearerToken.rejects(new Error('Connection got disposed.'))
            interval = auth.startTokenRefreshInterval(pollingTime)

            await clock.tickAsync(60_000)

            // Only the failure to get the token, at 10 seconds, starts a wait.
            assert.deepStrictEqual(attempts, [10, 30, 40, 50, 60])
            assert.deepStrictEqual(loggedEntries('info', 'Background token refresh'), [
                'amazonqLsp: Background token refresh failed, next attempt in 20s',
                'amazonqLsp: Background token refresh succeeded, next attempt in 10s',
            ])
            assert.deepStrictEqual(loggedEntries('error', 'Unable to update bearer token'), [
                'amazonqLsp: Unable to update bearer token: Error:socket hang up',
                'amazonqLsp: Unable to update bearer token: Error:Connection got disposed.',
            ])
        })

        it('sends the token again on each tick after a failed send, at the polling cadence', async function () {
            passRefresh()
            const sendRequest = sinon.stub().rejects(new Error('Connection got disposed.'))
            const client = { sendRequest, info: () => {} } as unknown as BaseLanguageClient
            const realAuth = new AmazonQLspAuth(client, authUtil)
            interval = realAuth.startTokenRefreshInterval(pollingTime)

            await clock.tickAsync(30_000) // the sends at 10, 20 and 30 seconds fail
            sendRequest.resolves()
            await clock.tickAsync(30_000) // the send at 40 succeeds; 50 and 60 skip the same token

            assert.deepStrictEqual(attempts, [10, 20, 30, 40, 50, 60])
            assert.strictEqual(sendRequest.callCount, 4, 'a failed send is not memoized')
            assert.deepStrictEqual(loggedEntries('info', 'Background token refresh'), [])
            assert.deepStrictEqual(loggedEntries('error', 'Unable to update bearer token'), [
                'amazonqLsp: Unable to update bearer token: Error:Connection got disposed.',
            ])
        })

        it('logs the recovery when a slow send to the language server finishes, and the next tick starts the next attempt', async function () {
            failRefresh()
            const realAuth = new AmazonQLspAuth({} as BaseLanguageClient, authUtil)
            sinon
                .stub(realAuth as any, '_updateBearerToken')
                .callsFake(() => new Promise((resolve) => globals.clock.setTimeout(resolve, 12_000)))
            interval = realAuth.startTokenRefreshInterval(pollingTime)
            await clock.tickAsync(35_000) // fails at 10 and 30 seconds; the next attempt is at 70

            passRefresh()
            await clock.tickAsync(65_000) // the attempt at 70 gets the token, and its send runs until 82

            // The send blocks the tick at 80, so the next attempt is at 90.
            assert.deepStrictEqual(attempts, [10, 30, 70, 90, 100])
            assert.deepStrictEqual(loggedEntries('info', 'Background token refresh'), [
                'amazonqLsp: Background token refresh failed, next attempt in 20s',
                'amazonqLsp: Background token refresh failed, next attempt in 40s',
                'amazonqLsp: Background token refresh succeeded, next attempt in 0s',
            ])
        })

        it('sends the current token on the next tick after a forced refresh sent an older one', async function () {
            getBearerToken.callsFake(async () => 'current token')
            slowFirstRefresh(() => 'older token')
            const realAuth = new AmazonQLspAuth({} as BaseLanguageClient, authUtil)
            const send = sinon.stub(realAuth as any, '_updateBearerToken').resolves()
            interval = realAuth.startTokenRefreshInterval(pollingTime)

            // For example a language server restart, whose slow refresh gets the token of the previous connection at
            // 25 seconds, while the handler of a connection switch sends the current token.
            const forced = realAuth.refreshConnection(true)
            await realAuth.refreshConnection()
            await clock.tickAsync(30_000)
            await forced

            // The ticks at 10 and 20 seconds skip the current token, which was the last one sent. The forced send at 25
            // makes the older token the last one sent, so the tick at 30 sends the current token again.
            assert.deepStrictEqual(send.args, [['current token'], ['older token'], ['current token']])
        })

        it('refreshes on the next tick after resetTokenRefreshBackoff()', async function () {
            failRefresh()
            interval = auth.startTokenRefreshInterval(pollingTime)
            await clock.tickAsync(75_000) // the next attempt is at 150 seconds

            auth.resetTokenRefreshBackoff('a test')
            await clock.tickAsync(25_000)

            assert.deepStrictEqual(attempts, [10, 30, 70, 80, 100])
            assert.deepStrictEqual(loggedEntries('info', 'backoff reset'), [
                'amazonqLsp: Background token refresh backoff reset by a test',
            ])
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
            assert.deepStrictEqual(loggedEntries('info', 'backoff reset'), [
                'amazonqLsp: Background token refresh backoff reset by an active connection or state change',
                'amazonqLsp: Background token refresh backoff reset by an Amazon Q connection or state change',
                'amazonqLsp: Background token refresh backoff reset by an SSO cache write',
                'amazonqLsp: Background token refresh backoff reset by an SSO cache write',
            ])
        })

        it('refreshes on the next tick when a token is saved while a failing attempt runs', async function () {
            passRefresh()
            slowFirstRefresh(() => {
                throw new Error('connect ETIMEDOUT')
            })
            interval = auth.startTokenRefreshInterval(pollingTime)
            const authWatch = auth.resetTokenRefreshBackoffOnAuthChange()
            await clock.tickAsync(15_000) // the attempt at 10 seconds fails at 35

            cacheFileChanged.fire(vscode.Uri.file('/sso/cache/token.json'))
            await clock.tickAsync(25_000)
            authWatch.dispose()

            // The reset lets the tick at 20 start an attempt, and the failure at 35 sets no wait.
            assert.deepStrictEqual(attempts, [10, 20, 30, 40])
            // No backoff was active at the reset, and the failure came after it.
            assert.deepStrictEqual(loggedEntries('info', 'Background token refresh'), [])
        })

        it('does not let an attempt that succeeds after a reset end the backoff', async function () {
            failRefresh()
            slowFirstRefresh(() => 'token')
            interval = auth.startTokenRefreshInterval(pollingTime)
            await clock.tickAsync(15_000) // the attempt at 10 seconds succeeds at 35

            auth.resetTokenRefreshBackoff('a test')
            await clock.tickAsync(65_000)

            // The attempt at 20 fails and waits 20 seconds. The success at 35 does not end the doubling.
            assert.deepStrictEqual(attempts, [10, 20, 40, 80])
        })

        it('does not send the token of an attempt that a connection change superseded', async function () {
            getBearerToken.callsFake(async () => {
                attempts.push(globals.clock.Date.now() / 1000)
                return 'new connection token'
            })
            slowFirstRefresh(() => 'old connection token')
            interval = auth.startTokenRefreshInterval(pollingTime)
            const authWatch = auth.resetTokenRefreshBackoffOnAuthChange()
            await clock.tickAsync(15_000) // the attempt at 10 seconds gets the old connection's token at 35

            amazonQConnectionChanged.fire()
            await clock.tickAsync(25_000)
            authWatch.dispose()

            // The reset lets the tick at 20 start an attempt. The attempt at 10 settles after it and sends nothing.
            assert.deepStrictEqual(attempts, [10, 20, 30, 40])
            assert.deepStrictEqual(updateBearerToken.args, [
                ['new connection token', false],
                ['new connection token', false],
                ['new connection token', false],
            ])
        })

        it('does not let an attempt that fails after a reset start a wait', async function () {
            passRefresh()
            getBearerToken.onFirstCall().callsFake(async () => {
                attempts.push(globals.clock.Date.now() / 1000)
                await new Promise((resolve) => globals.clock.setTimeout(resolve, 7_000))
                throw new Error('connect ETIMEDOUT')
            })
            interval = auth.startTokenRefreshInterval(pollingTime)
            await clock.tickAsync(15_000) // the attempt at 10 seconds fails at 17

            auth.resetTokenRefreshBackoff('a test')
            await clock.tickAsync(5_000)

            assert.deepStrictEqual(attempts, [10, 20])
            assert.deepStrictEqual(loggedEntries('info', 'Background token refresh'), [])
        })

        it('does not let an attempt abandoned after 5 minutes change the backoff when it fails later', async function () {
            failRefresh()
            getBearerToken.onFirstCall().callsFake(async () => {
                attempts.push(globals.clock.Date.now() / 1000)
                await new Promise((resolve) => globals.clock.setTimeout(resolve, 305_000))
                throw new Error('connect ETIMEDOUT')
            })
            interval = auth.startTokenRefreshInterval(pollingTime)

            // The attempt at 10 seconds is abandoned at 310 and fails at 315, after the attempt at 310 failed.
            await clock.tickAsync(370_000)

            assert.deepStrictEqual(attempts, [10, 310, 330, 370])
            assert.deepStrictEqual(loggedEntries('info', 'Background token refresh'), [
                'amazonqLsp: Background token refresh attempt has not settled, starting a new attempt',
                'amazonqLsp: Background token refresh failed, next attempt in 20s',
                'amazonqLsp: Background token refresh failed, next attempt in 40s',
                'amazonqLsp: Background token refresh failed, next attempt in 80s',
            ])
        })

        it('keeps the backoff when there is no valid connection to refresh', async function () {
            let connectionValid = true
            Object.assign(authUtil, { isConnectionValid: () => connectionValid })
            failRefresh()
            interval = auth.startTokenRefreshInterval(pollingTime)
            await clock.tickAsync(35_000) // fails at 10 and 30 seconds; the next attempt is at 70

            connectionValid = false
            await clock.tickAsync(40_000) // the tick at 70 has nothing to get
            connectionValid = true
            await clock.tickAsync(35_000)

            // The wait is still 40 seconds after the tick at 70, so the failure at 80 waits 80 seconds.
            assert.deepStrictEqual(attempts, [10, 30, 80])
            assert.deepStrictEqual(loggedEntries('info', 'Background token refresh'), [
                'amazonqLsp: Background token refresh failed, next attempt in 20s',
                'amazonqLsp: Background token refresh failed, next attempt in 40s',
                'amazonqLsp: Background token refresh failed, next attempt in 80s',
            ])
        })

        it('refreshConnection() sends a token once, and refreshConnection(true) and refreshConnectionAtStartup() send it again', async function () {
            passRefresh()
            const realAuth = new AmazonQLspAuth({} as BaseLanguageClient, authUtil)
            const send = sinon.stub(realAuth as any, '_updateBearerToken').resolves()

            await realAuth.refreshConnection()
            await realAuth.refreshConnection()
            assert.deepStrictEqual(send.args, [['token']], 'the same token is sent once')

            await realAuth.refreshConnection(true)
            assert.deepStrictEqual(send.args, [['token'], ['token']])

            await realAuth.refreshConnection()
            assert.strictEqual(send.callCount, 2, 'the forced send is the last one sent')

            await realAuth.refreshConnectionAtStartup()
            assert.strictEqual(send.callCount, 3)
        })

        it('refreshConnectionAtStartup() does not make its token the last one sent, so the first tick sends it again', async function () {
            passRefresh()
            const sendRequest = sinon.stub().resolves()
            const client = { sendRequest, info: () => {} } as unknown as BaseLanguageClient
            const realAuth = new AmazonQLspAuth(client, authUtil)

            await realAuth.refreshConnectionAtStartup()
            interval = realAuth.startTokenRefreshInterval(pollingTime)
            await clock.tickAsync(10_000)

            // As before this change, the tick at 10 seconds sends the same token again, for example to a language
            // server that restarted before its restart handler was registered.
            assert.deepStrictEqual(attempts, [0, 10])
            assert.deepStrictEqual(
                sendRequest.args.map(([method]) => method),
                ['aws/credentials/token/update', 'aws/credentials/token/update']
            )
        })

        it('refreshConnectionAtStartup() rejects when sending the token to the language server fails', async function () {
            passRefresh()
            const sendRequest = sinon.stub().rejects(new Error('Connection got disposed.'))
            const client = { sendRequest, info: () => {} } as unknown as BaseLanguageClient
            const realAuth = new AmazonQLspAuth(client, authUtil)

            // As before this change, so that the start of the language server fails and falls back to the bundled one.
            await assert.rejects(realAuth.refreshConnectionAtStartup(), /Connection got disposed/)
            assert.strictEqual(sendRequest.callCount, 1)
            assert.deepStrictEqual(loggedEntries('error', 'Unable to update bearer token'), [])
        })

        it('refreshConnection(true) resets the backoff', async function () {
            failRefresh()
            interval = auth.startTokenRefreshInterval(pollingTime)
            await clock.tickAsync(75_000) // the next attempt is at 150 seconds

            await assert.rejects(auth.refreshConnection(true), /socket hang up/)
            await clock.tickAsync(5_000)

            assert.deepStrictEqual(attempts, [10, 30, 70, 75, 80])
            assert.deepStrictEqual(loggedEntries('info', 'backoff reset'), [
                'amazonqLsp: Background token refresh backoff reset by a forced refresh',
            ])
        })

        it('refreshes on the next tick when the system clock moves back during a wait', async function () {
            failRefresh()
            interval = auth.startTokenRefreshInterval(pollingTime)
            await clock.tickAsync(15_000) // fails at 10 seconds; the next attempt is due at 30

            clock.setSystemTime(globals.clock.Date.now() - 3_600_000)
            await clock.tickAsync(5_000)

            assert.deepStrictEqual(attempts, [10, 20 - 3600])
        })

        it('lets a system clock that moves back 60 seconds stretch a short wait by 60 seconds', async function () {
            failRefresh()
            interval = auth.startTokenRefreshInterval(pollingTime)
            await clock.tickAsync(15_000) // fails at 10 seconds; the next attempt is due at 30, 15 seconds from now

            clock.setSystemTime(globals.clock.Date.now() - 60_000) // the attempt is now due 75 seconds from now
            await clock.tickAsync(70_000) // the ticks read -40 to 20 seconds
            assert.deepStrictEqual(attempts, [10])

            await clock.tickAsync(5_000) // the tick that reads 30 seconds, 75 seconds after the jump
            assert.deepStrictEqual(attempts, [10, 30])
        })

        it('ignores a wait that a system clock moving back 60 seconds puts more than 5 minutes from now', async function () {
            failRefresh()
            interval = auth.startTokenRefreshInterval(pollingTime)
            await clock.tickAsync(320_000) // fails at 10, 30, 70, 150 and 310 seconds; the next attempt is due at 610

            clock.setSystemTime(globals.clock.Date.now() - 60_000) // the attempt would be due 350 seconds from now
            await clock.tickAsync(10_000) // the tick that reads 270 seconds

            assert.deepStrictEqual(attempts, [10, 30, 70, 150, 310, 270])
        })

        // The two tests below check the 5 minute bound from both sides. The wait of the attempt due at 610 seconds ends
        // half a tick early, at 605, and the first tick after a move back of N seconds reads 330 - N seconds.
        it('ignores a wait that ends 305 seconds after the tick that follows a system clock move back of 30 seconds', async function () {
            failRefresh()
            interval = auth.startTokenRefreshInterval(pollingTime)
            await clock.tickAsync(320_000) // fails at 10, 30, 70, 150 and 310 seconds; the wait ends at 605

            clock.setSystemTime(globals.clock.Date.now() - 30_000)
            await clock.tickAsync(10_000) // the tick that reads 300 seconds

            assert.deepStrictEqual(attempts, [10, 30, 70, 150, 310, 300])
        })

        it('keeps a wait that ends 295 seconds after the tick that follows a system clock move back of 20 seconds', async function () {
            failRefresh()
            interval = auth.startTokenRefreshInterval(pollingTime)
            await clock.tickAsync(320_000) // fails at 10, 30, 70, 150 and 310 seconds; the wait ends at 605

            clock.setSystemTime(globals.clock.Date.now() - 20_000)
            await clock.tickAsync(10_000) // the tick that reads 310 seconds
            assert.deepStrictEqual(attempts, [10, 30, 70, 150, 310])

            await clock.tickAsync(300_000) // the tick that reads 610 seconds starts the attempt
            assert.deepStrictEqual(attempts, [10, 30, 70, 150, 310, 610])
        })

        it('does not start another attempt while one is still running', async function () {
            getBearerToken.callsFake(async () => {
                attempts.push(globals.clock.Date.now() / 1000)
                await new Promise((resolve) => globals.clock.setTimeout(resolve, 25_000))
                throw new Error('connect ETIMEDOUT')
            })
            interval = auth.startTokenRefreshInterval(pollingTime)

            // The attempt at 10 seconds fails at 35, after its 20 second wait, so the tick at 40 starts the next one.
            await clock.tickAsync(60_000)

            assert.deepStrictEqual(attempts, [10, 40])
            assert.deepStrictEqual(loggedEntries('info', 'Background token refresh'), [
                'amazonqLsp: Background token refresh failed, next attempt in 0s',
            ])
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
            assert.deepStrictEqual(loggedEntries('info', 'Background token refresh'), [
                'amazonqLsp: Background token refresh attempt has not settled, starting a new attempt',
            ])
        })

        it('starts a new attempt when the system clock moves back to before the running attempt started', async function () {
            passRefresh()
            interval = auth.startTokenRefreshInterval(pollingTime)
            await clock.tickAsync(30_000) // refreshes at 10, 20 and 30 seconds
            getBearerToken.callsFake(async () => {
                attempts.push(globals.clock.Date.now() / 1000)
                await new Promise((resolve) => globals.clock.setTimeout(resolve, 25_000))
                return 'token'
            })
            await clock.tickAsync(15_000) // the attempt at 40 seconds runs until 65

            // The next tick reads 35 seconds, before the running attempt started, so that attempt no longer blocks it.
            clock.setSystemTime(globals.clock.Date.now() - 15_000)
            await clock.tickAsync(5_000)

            assert.deepStrictEqual(attempts, [10, 20, 30, 40, 35])
            assert.deepStrictEqual(loggedEntries('info', 'Background token refresh'), [
                'amazonqLsp: Background token refresh attempt has not settled, starting a new attempt',
            ])
        })

        it('keeps blocking the next tick when the system clock moves back less than the time since the running attempt started', async function () {
            passRefresh()
            interval = auth.startTokenRefreshInterval(pollingTime)
            await clock.tickAsync(30_000) // refreshes at 10, 20 and 30 seconds
            getBearerToken.callsFake(async () => {
                attempts.push(globals.clock.Date.now() / 1000)
                await new Promise((resolve) => globals.clock.setTimeout(resolve, 25_000))
                return 'token'
            })
            await clock.tickAsync(15_000) // the attempt at 40 seconds runs until 65

            // The next tick reads 48 seconds, after the running attempt started, so that attempt still blocks it.
            clock.setSystemTime(globals.clock.Date.now() - 2_000)
            await clock.tickAsync(5_000)

            assert.deepStrictEqual(attempts, [10, 20, 30, 40])
            assert.deepStrictEqual(loggedEntries('info', 'Background token refresh'), [])
        })

        it('startTokenRefresh() starts the refresh and its backoff resets, and disposing it stops both', async function () {
            failRefresh()
            const refresh = auth.startTokenRefresh(pollingTime)
            await clock.tickAsync(75_000) // fails at 10, 30 and 70 seconds; the next attempt is at 150

            activeConnectionChanged.fire()
            await clock.tickAsync(10_000) // refreshes at 80
            refresh.dispose()
            cacheFileChanged.fire(vscode.Uri.file('/sso/cache/token.json'))
            await clock.tickAsync(300_000)

            assert.deepStrictEqual(attempts, [10, 30, 70, 80])
            assert.deepStrictEqual(loggedEntries('info', 'backoff reset'), [
                'amazonqLsp: Background token refresh backoff reset by an active connection or state change',
            ])
        })

        it('startTokenRefresh() starts no interval when subscribing to the reset events throws', async function () {
            passRefresh()
            Object.assign(authUtil, { auth: { onDidChangeActiveConnection: activeConnectionChanged.event } })

            assert.throws(() => auth.startTokenRefresh(pollingTime), TypeError)
            await clock.tickAsync(30_000)

            assert.deepStrictEqual(attempts, [])
        })

        describe('on the SageMaker IAM path', function () {
            const appType = process.env.SAGEMAKER_APP_TYPE
            let getCredentials: sinon.SinonStub
            let updateIamCredentials: sinon.SinonStub

            beforeEach(function () {
                // isSageMaker() needs the SageMaker app name and a SageMaker environment variable. It reads the app
                // name through the vscode API object that VS Code gives the core package, not the one imported here.
                const coreVscode: typeof vscode = createRequire(require.resolve('aws-core-vscode/shared'))('vscode')
                sinon.stub(coreVscode.env, 'appName').value('SageMaker Code Editor')
                process.env.SAGEMAKER_APP_TYPE = 'JupyterLab'
                getCredentials = sinon.stub()
                Object.assign(authUtil, { conn: { type: 'iam' }, getCredentials })
                updateIamCredentials = sinon.stub(auth, 'updateIamCredentials').resolves()
            })

            afterEach(function () {
                if (appType === undefined) {
                    delete process.env.SAGEMAKER_APP_TYPE
                } else {
                    process.env.SAGEMAKER_APP_TYPE = appType
                }
            })

            it('sends the IAM credentials that getCredentials() returned', async function () {
                const credentials = { accessKeyId: 'id', secretAccessKey: 'secret', sessionToken: 'session' }
                getCredentials.resolves(credentials)
                interval = auth.startTokenRefreshInterval(pollingTime)

                await clock.tickAsync(10_000)

                assert.strictEqual(updateIamCredentials.callCount, 1)
                assert.strictEqual(updateIamCredentials.firstCall.args[0], credentials)
                assert.strictEqual(getBearerToken.callCount, 0)
            })

            it('waits 20 and 40 seconds while getting IAM credentials fails', async function () {
                getCredentials.callsFake(async () => {
                    attempts.push(globals.clock.Date.now() / 1000)
                    throw new Error('socket hang up')
                })
                interval = auth.startTokenRefreshInterval(pollingTime)

                await clock.tickAsync(75_000)

                assert.deepStrictEqual(attempts, [10, 30, 70])
                assert.strictEqual(updateIamCredentials.callCount, 0)
            })

            it('sends the IAM credentials again on each tick after a failed send, at the polling cadence', async function () {
                const credentials = { accessKeyId: 'id', secretAccessKey: 'secret', sessionToken: 'session' }
                getCredentials.resolves(credentials)
                const sendRequest = sinon.stub().rejects(new Error('Connection got disposed.'))
                const client = { sendRequest, info: () => {} } as unknown as BaseLanguageClient
                const realAuth = new AmazonQLspAuth(client, authUtil)
                interval = realAuth.startTokenRefreshInterval(pollingTime)

                await clock.tickAsync(30_000) // the sends at 10, 20 and 30 seconds fail
                sendRequest.resolves()
                await clock.tickAsync(30_000) // the send at 40 succeeds; 50 and 60 skip the same credentials

                assert.strictEqual(getCredentials.callCount, 6)
                assert.deepStrictEqual(
                    sendRequest.args.map(([method]) => method),
                    new Array(4).fill('aws/credentials/iam/update'),
                    'a failed send is not memoized'
                )
                assert.deepStrictEqual(loggedEntries('info', 'Background token refresh'), [])
                assert.deepStrictEqual(loggedEntries('error', 'Unable to update bearer token'), [
                    'amazonqLsp: Unable to update bearer token: Error:Connection got disposed.',
                ])
            })

            it('sends the current credentials on the next tick after a forced refresh sent older ones', async function () {
                const current = { accessKeyId: 'current id', secretAccessKey: 'secret', sessionToken: 'session' }
                const older = { accessKeyId: 'older id', secretAccessKey: 'secret', sessionToken: 'session' }
                getCredentials.resolves(current)
                getCredentials.onFirstCall().callsFake(async () => {
                    await new Promise((resolve) => globals.clock.setTimeout(resolve, 25_000))
                    return older
                })
                const realAuth = new AmazonQLspAuth({} as BaseLanguageClient, authUtil)
                const send = sinon.stub(realAuth as any, '_updateIamCredentials').resolves()
                interval = realAuth.startTokenRefreshInterval(pollingTime)

                const forced = realAuth.refreshConnection(true) // gets the older credentials at 25 seconds
                await realAuth.refreshConnection()
                await clock.tickAsync(30_000)
                await forced
                assert.deepStrictEqual(send.args, [[current], [older], [current]])

                await realAuth.refreshConnection(true)
                assert.deepStrictEqual(
                    send.args,
                    [[current], [older], [current], [current]],
                    'a forced send always sends'
                )
            })

            it('refreshConnectionAtStartup() does not make its IAM credentials the last ones sent, so the first tick sends them again', async function () {
                const credentials = { accessKeyId: 'id', secretAccessKey: 'secret', sessionToken: 'session' }
                getCredentials.resolves(credentials)
                const realAuth = new AmazonQLspAuth({} as BaseLanguageClient, authUtil)
                const send = sinon.stub(realAuth as any, '_updateIamCredentials').resolves()

                await realAuth.refreshConnectionAtStartup()
                interval = realAuth.startTokenRefreshInterval(pollingTime)
                await clock.tickAsync(10_000)

                assert.deepStrictEqual(send.args, [[credentials], [credentials]])
            })
        })
    })

    describe('startTokenRefresh with a real AuthUtil', function () {
        let testAuth: ReturnType<typeof createTestAuth>
        let clock: ReturnType<typeof installFakeClock> | undefined
        let refresh: vscode.Disposable | undefined

        beforeEach(function () {
            testAuth = createTestAuth(globals.globalState)
        })

        afterEach(async function () {
            refresh?.dispose()
            clock?.uninstall()
            refresh = clock = undefined
            sinon.restore()
            await testAuth.logout()
        })

        it('backs off while the token refresh fails with a network error, and ends the backoff on a connection switch', async function () {
            const authUtil = new AuthUtil(testAuth)
            const conn = await testAuth.createConnection(createSsoProfile({ scopes: amazonQScopes }))
            const otherConn = await testAuth.createConnection(
                createSsoProfile({ startUrl: 'https://d-9876543210.awsapps.com/start', scopes: amazonQScopes })
            )
            await authUtil.secondaryAuth.useNewConnection(conn)
            const attempts: string[] = []
            testAuth.getTestTokenProvider(conn).getToken.callsFake(async () => {
                attempts.push(`first at ${globals.clock.Date.now() / 1000}`)
                throw new Error('connect ECONNREFUSED 127.0.0.1:443')
            })
            const auth = new AmazonQLspAuth({} as BaseLanguageClient, authUtil)
            const updateBearerToken = sinon.stub(auth, 'updateBearerToken').resolves()
            clock = installFakeClock()
            refresh = auth.startTokenRefresh(10_000)

            await clock.tickAsync(75_000)

            // The network error keeps the connection valid and fires none of the events that end the backoff.
            assert.strictEqual(authUtil.isConnectionValid(), true)
            assert.deepStrictEqual(attempts, ['first at 10', 'first at 30', 'first at 70'])

            // Switching the core connection fires the real Auth event. Amazon Q keeps its saved connection.
            await testAuth.useConnection(otherConn)
            await clock.tickAsync(10_000)
            testAuth.getTestTokenProvider(otherConn).getToken.callsFake(async () => {
                attempts.push(`other at ${globals.clock.Date.now() / 1000}`)
                return { accessToken: 'other token', expiresAt: new Date(globals.clock.Date.now() + 3_600_000) }
            })
            // Switching the Amazon Q connection fires the real SecondaryAuth event.
            await authUtil.secondaryAuth.useNewConnection(otherConn)
            await clock.tickAsync(20_000)

            // Each switch lets the next tick refresh: at 80 instead of 150, and at 90 instead of 100.
            assert.deepStrictEqual(attempts, [
                'first at 10',
                'first at 30',
                'first at 70',
                'first at 80',
                'other at 90',
                'other at 100',
            ])
            assert.deepStrictEqual(updateBearerToken.args, [
                ['other token', false],
                ['other token', false],
            ])
            assert.deepStrictEqual(loggedEntries('info', 'backoff reset'), [
                'amazonqLsp: Background token refresh backoff reset by an active connection or state change',
                'amazonqLsp: Background token refresh backoff reset by an Amazon Q connection or state change',
            ])
        })

        it('refreshConnectionAtStartup() rejects when getting the token fails with a network error, as before this change', async function () {
            const authUtil = new AuthUtil(testAuth)
            const conn = await testAuth.createConnection(createSsoProfile({ scopes: amazonQScopes }))
            await authUtil.secondaryAuth.useNewConnection(conn)
            testAuth.getTestTokenProvider(conn).getToken.rejects(new Error('connect ECONNREFUSED 127.0.0.1:443'))
            const auth = new AmazonQLspAuth({} as BaseLanguageClient, authUtil)
            const send = sinon.stub(auth as any, '_updateBearerToken').resolves()

            await assert.rejects(
                auth.refreshConnectionAtStartup(),
                /Failed to update connection due to networking issues/
            )

            assert.strictEqual(authUtil.isConnectionValid(), true)
            assert.strictEqual(send.callCount, 0)
            assert.deepStrictEqual(loggedEntries('error', 'Unable to update bearer token'), [])
        })

        it('refreshConnectionAtStartup() rejects when the connection becomes invalid, as before this change', async function () {
            const authUtil = new AuthUtil(testAuth)
            const conn = await testAuth.createConnection(createSsoProfile({ scopes: amazonQScopes }))
            await authUtil.secondaryAuth.useNewConnection(conn)
            // The token cannot be refreshed, so core marks the connection invalid and asks the user to sign in again.
            testAuth.getTestTokenProvider(conn).getToken.resolves(undefined)
            getTestWindow().onDidShowMessage((message) => message.selectItem('No'))
            const auth = new AmazonQLspAuth({} as BaseLanguageClient, authUtil)
            const send = sinon.stub(auth as any, '_updateBearerToken').resolves()
            // Installed before the prompt, so that core's 60 second timeout for it never fires.
            clock = installFakeClock()

            await assert.rejects(auth.refreshConnectionAtStartup(), /User cancelled login/)

            assert.strictEqual(authUtil.isConnectionValid(), false)
            assert.strictEqual(send.callCount, 0)
        })
    })
})
