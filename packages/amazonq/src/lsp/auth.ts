/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    bearerCredentialsUpdateRequestType,
    iamCredentialsUpdateRequestType,
    ConnectionMetadata,
    NotificationType,
    RequestType,
    ResponseMessage,
    UpdateCredentialsParams,
} from '@aws/language-server-runtimes/protocol'
import * as jose from 'jose'
import * as crypto from 'crypto'
import * as vscode from 'vscode'
import { BaseLanguageClient } from 'vscode-languageclient'
import { AuthUtil } from 'aws-core-vscode/codewhisperer'
import { Writable } from 'stream'
import { onceChanged } from 'aws-core-vscode/utils'
import { getLogger, globals, oneMinute, isSageMaker } from 'aws-core-vscode/shared'
import { isSsoConnection, isIamConnection, areCredentialsEqual } from 'aws-core-vscode/auth'

export const encryptionKey = crypto.randomBytes(32)

/**
 * Longest wait between background token refresh attempts after repeated failures. It also limits how long a running
 * attempt blocks the next one, and `isWaiting` treats a longer wait as a sign that the system clock moved back.
 */
const maxTokenRefreshBackoff = 5 * oneMinute

/** Whether `now` is before `until`. A wait longer than the maximum backoff means the system clock moved back. */
function isWaiting(until: number, now: number): boolean {
    return until > now && until - now <= maxTokenRefreshBackoff
}

/**
 * Wraps `send` so that a call with a value equal to the value of the previous call returns that call's promise instead
 * of sending again. A call with `force` always sends, and the next call compares with its value. A send that fails is
 * forgotten, so the next call sends again.
 */
function sendWhenChanged<T>(
    send: (value: T) => Promise<void>,
    isEqual: (previous: T, current: T) => boolean
): (value: T, force?: boolean) => Promise<void> {
    let previous: { value: T; sent: Promise<void> } | undefined
    return (value, force = false) => {
        if (!force && previous !== undefined && isEqual(previous.value, value)) {
            return previous.sent
        }
        const current = { value, sent: send(value) }
        previous = current
        current.sent.catch(() => {
            if (previous === current) {
                previous = undefined
            }
        })
        return current.sent
    }
}

/**
 * Sends a json payload to the language server, who is waiting to know what the encryption key is.
 * Code reference: https://github.com/aws/language-servers/blob/7da212185a5da75a72ce49a1a7982983f438651a/client/vscode/src/credentialsActivation.ts#L77
 */
export function writeEncryptionInit(stream: Writable): void {
    const request = {
        version: '1.0',
        mode: 'JWT',
        key: encryptionKey.toString('base64'),
    }
    stream.write(JSON.stringify(request))
    stream.write('\n')
}

/**
 * Request for custom notifications that Update Credentials and tokens.
 * See core\aws-lsp-core\src\credentials\updateCredentialsRequest.ts for details
 */
export interface UpdateCredentialsRequest {
    /**
     * Encrypted token (JWT or PASETO)
     * The token's contents differ whether IAM or Bearer token is sent
     */
    data: string
    /**
     * Used by the runtime based language servers.
     * Signals that this client will encrypt its credentials payloads.
     */
    encrypted: boolean
}

export const notificationTypes = {
    updateBearerToken: new RequestType<UpdateCredentialsRequest, ResponseMessage, Error>(
        'aws/credentials/token/update'
    ),
    deleteBearerToken: new NotificationType('aws/credentials/token/delete'),
    getConnectionMetadata: new RequestType<undefined, ConnectionMetadata, Error>(
        'aws/credentials/getConnectionMetadata'
    ),
}

/**
 * Facade over our VSCode Auth that does crud operations on the language server auth
 */
export class AmazonQLspAuth {
    #logErrorIfChanged = onceChanged((s) => getLogger('amazonqLsp').error(s))
    /** Current wait after consecutive background refresh failures, 0 while refreshes succeed. */
    #tokenRefreshBackoff = 0
    #nextTokenRefreshTime = 0
    /**
     * Changes when a background attempt starts and on each reset. Only the attempt that holds the current value changes
     * the backoff or sends what it got, so an attempt that a newer attempt or a reset superseded does neither.
     */
    #tokenRefreshGeneration = 0
    /**
     * Until this time, the running background attempt blocks the next one, unless the system clock moved back to before
     * the attempt started. 0 while none runs, or after a reset.
     */
    #tokenRefreshTimeout = 0

    constructor(
        private readonly client: BaseLanguageClient,
        private readonly authUtil: AuthUtil = AuthUtil.instance
    ) {}

    /**
     * @param force send the token or credentials even when they equal the last ones sent, end any background refresh
     * backoff and the block from a running background attempt, and supersede that attempt; see
     * {@link resetTokenRefreshBackoff}
     */
    async refreshConnection(force: boolean = false) {
        if (force) {
            this.resetTokenRefreshBackoff('a forced refresh')
        }
        const sendCredentials = await this.#obtainCredentials(force ? 'force' : 'whenChanged')
        await sendCredentials?.()
    }

    /**
     * Gets the token or credentials when the language server starts and sends them directly, so they do not become the
     * last ones sent, and the next send through {@link updateBearerToken} or {@link updateIamCredentials}, normally the
     * first background tick, sends them again. A failure to get or send them rejects.
     */
    async refreshConnectionAtStartup() {
        const sendCredentials = await this.#obtainCredentials('direct')
        await sendCredentials?.()
    }

    /**
     * Gets the bearer token, or on SageMaker the IAM credentials, of a valid connection. This can make a network call.
     * Returns a function that sends them to the language server, or undefined when there is nothing to send. With
     * 'whenChanged' or 'force', the function sends them through {@link updateBearerToken} or
     * {@link updateIamCredentials} with `force` false or true. With 'direct', it sends them without that check, so
     * they do not become the last ones sent.
     */
    async #obtainCredentials(send: 'whenChanged' | 'force' | 'direct'): Promise<(() => Promise<void>) | undefined> {
        const activeConnection = this.authUtil.conn
        if (this.authUtil.isConnectionValid()) {
            if (isSsoConnection(activeConnection)) {
                // Existing SSO path
                const token = await this.authUtil.getBearerToken()
                return send === 'direct'
                    ? () => this._updateBearerToken(token)
                    : () => this.updateBearerToken(token, send === 'force')
            } else if (isSageMaker() && isIamConnection(activeConnection)) {
                // New SageMaker IAM path
                const credentials = await this.authUtil.getCredentials()
                return send === 'direct'
                    ? () => this._updateIamCredentials(credentials)
                    : () => this.updateIamCredentials(credentials, send === 'force')
            }
        }
        return undefined
    }

    async logRefreshError(e: unknown) {
        const err = e as Error
        this.#logErrorIfChanged(`Unable to update bearer token: ${err.name}:${err.message}`)
    }

    /** Sends the bearer token, unless it equals the last token sent; see {@link sendWhenChanged}. */
    public updateBearerToken = sendWhenChanged(
        (token: string) => this._updateBearerToken(token),
        (previous, current) => previous === current
    )
    private async _updateBearerToken(token: string) {
        const request = await this.createUpdateBearerCredentialsRequest(token)

        // "aws/credentials/token/update"
        // https://github.com/aws/language-servers/blob/44d81f0b5754747d77bda60b40cc70950413a737/core/aws-lsp-core/src/credentials/credentialsProvider.ts#L27
        await this.client.sendRequest(bearerCredentialsUpdateRequestType.method, request)

        this.client.info(`UpdateBearerToken: ${JSON.stringify(request)}`)
    }

    /** Sends the IAM credentials, unless they equal the last credentials sent; see {@link sendWhenChanged}. */
    public updateIamCredentials = sendWhenChanged(
        (credentials: any) => this._updateIamCredentials(credentials),
        areCredentialsEqual
    )
    private async _updateIamCredentials(credentials: any) {
        getLogger().info(
            `[SageMaker Debug] Updating IAM credentials - credentials received: ${credentials ? 'YES' : 'NO'}`
        )
        if (credentials) {
            getLogger().info(
                `[SageMaker Debug] IAM credentials structure: accessKeyId=${credentials.accessKeyId ? 'present' : 'missing'}, secretAccessKey=${credentials.secretAccessKey ? 'present' : 'missing'}, sessionToken=${credentials.sessionToken ? 'present' : 'missing'},  expiration=${credentials.expiration ? 'present' : 'missing'}`
            )
        }

        const request = await this.createUpdateIamCredentialsRequest(credentials)

        // "aws/credentials/iam/update"
        await this.client.sendRequest(iamCredentialsUpdateRequestType.method, request)

        this.client.info(`UpdateIamCredentials: ${JSON.stringify(request)}`)
        getLogger().info(`[SageMaker Debug] IAM credentials update request sent successfully`)
    }

    /**
     * Ends the background refresh backoff and the block from a running attempt, so that the next tick refreshes, e.g.
     * after the user signs in. A background attempt that is still getting the token or credentials is superseded: it
     * does not send what it gets, and its failure does not change the backoff. Logs one line that names `reason` when a
     * backoff was active.
     */
    public resetTokenRefreshBackoff(reason: string) {
        if (this.#tokenRefreshBackoff !== 0) {
            getLogger('amazonqLsp').info(`Background token refresh backoff reset by ${reason}`)
        }
        this.#tokenRefreshTimeout = 0
        this.#tokenRefreshGeneration++
        this.#endTokenRefreshBackoff()
    }

    #endTokenRefreshBackoff() {
        this.#tokenRefreshBackoff = 0
        this.#nextTokenRefreshTime = 0
    }

    /**
     * Ends the background refresh backoff when the core active connection or its state changes, when the Amazon Q
     * connection or its state changes, or when a JSON file in the SSO cache folder is created or changed (e.g. a token
     * saved by a login, another caller or another window), so that the next tick uses the new connection or token.
     */
    public resetTokenRefreshBackoffOnAuthChange(): vscode.Disposable {
        const resetBy = (reason: string) => () => this.resetTokenRefreshBackoff(reason)
        return vscode.Disposable.from(
            // Core also fires this event when the state of its active connection changes, except to 'authenticating'.
            this.authUtil.auth.onDidChangeActiveConnection(resetBy('an active connection or state change')),
            // Amazon Q can switch to a stored connection without a core active connection change. This event also
            // fires on each state change of the Amazon Q connection.
            this.authUtil.secondaryAuth.onDidChangeActiveConnection(resetBy('an Amazon Q connection or state change')),
            this.authUtil.auth.cacheWatcher.onDidCreate(resetBy('an SSO cache write')),
            this.authUtil.auth.cacheWatcher.onDidChange(resetBy('an SSO cache write'))
        )
    }

    /**
     * Starts {@link startTokenRefreshInterval} and {@link resetTokenRefreshBackoffOnAuthChange}. Disposing the result
     * stops both.
     */
    public startTokenRefresh(pollingTime: number): vscode.Disposable {
        // Subscribe first, so that a throw while subscribing starts no interval.
        const resets = this.resetTokenRefreshBackoffOnAuthChange()
        const interval = this.startTokenRefreshInterval(pollingTime)
        return vscode.Disposable.from(resets, {
            dispose: () => globals.clock.clearInterval(interval),
        })
    }

    /**
     * Refreshes the connection every `pollingTime` ms. Getting the token or credentials may make a network call, so
     * after consecutive failures to get them, attempts start 2 * `pollingTime` apart, doubling up to 5 minutes. A
     * failure to send them to the language server keeps the `pollingTime` cadence. This does not subscribe to the events
     * that reset the backoff; outside tests, use {@link startTokenRefresh}.
     */
    public startTokenRefreshInterval(pollingTime: number = oneMinute / 2) {
        const interval = globals.clock.setInterval(async () => {
            const now = globals.clock.Date.now()
            // Let an attempt that outlasts the interval settle, so one failure counts once. The block lasts up to
            // 5 minutes, and a reset or a system clock that moved back to before the attempt started ends it.
            if (isWaiting(this.#tokenRefreshTimeout, now) || isWaiting(this.#nextTokenRefreshTime, now)) {
                return
            }
            if (this.#tokenRefreshTimeout !== 0) {
                getLogger('amazonqLsp').info('Background token refresh attempt has not settled, starting a new attempt')
            }
            const timeout = now + maxTokenRefreshBackoff
            this.#tokenRefreshTimeout = timeout
            try {
                await this.#refreshInBackground(now, pollingTime)
            } catch (e) {
                await this.logRefreshError(e)
            } finally {
                if (this.#tokenRefreshTimeout === timeout) {
                    this.#tokenRefreshTimeout = 0
                }
            }
        }, pollingTime)
        return interval
    }

    /**
     * Runs one background attempt that started at `start`. Only a failure to get the token or credentials grows the
     * backoff, and getting them ends it. With no valid connection there is nothing to get, and the backoff stays as it
     * is until a reset. An attempt that a newer attempt or a reset superseded changes nothing when it settles: it does
     * not change the backoff, and it does not send what it got, which can belong to the previous connection.
     */
    async #refreshInBackground(start: number, pollingTime: number) {
        const generation = ++this.#tokenRefreshGeneration
        const sendCredentials = await this.#obtainCredentials('whenChanged').catch((e) => {
            if (generation === this.#tokenRefreshGeneration) {
                const backoff = Math.min(2 * (this.#tokenRefreshBackoff || pollingTime), maxTokenRefreshBackoff)
                if (backoff !== this.#tokenRefreshBackoff) {
                    this.#logBackoff('failed', start + backoff)
                }
                this.#tokenRefreshBackoff = backoff
                // The wait counts from the attempt's start. It ends half a tick early, so that the tick due at its
                // end still runs when that tick reads the clock a few ms early.
                this.#nextTokenRefreshTime = start + backoff - pollingTime / 2
            }
            throw e
        })
        if (generation !== this.#tokenRefreshGeneration || sendCredentials === undefined) {
            return
        }
        const recovered = this.#tokenRefreshBackoff !== 0
        this.#endTokenRefreshBackoff()
        try {
            // A failed send to the language server keeps the cadence, and the next tick sends again.
            await sendCredentials()
        } finally {
            // After the send, which the next attempt waits for, also when the send fails.
            if (recovered) {
                this.#logBackoff('succeeded', start + pollingTime)
            }
        }
    }

    /**
     * Logs `result` and the time left until the next attempt is due at `due`, in whole seconds rounded up, or 0 when
     * that time has passed. The next attempt starts on the tick at `due`, or on the next tick when `due` has passed.
     * Call it when the attempt has nothing left to do, because a running attempt blocks the next one.
     */
    #logBackoff(result: 'failed' | 'succeeded', due: number) {
        const seconds = Math.max(0, Math.ceil((due - globals.clock.Date.now()) / 1000))
        getLogger('amazonqLsp').info(`Background token refresh ${result}, next attempt in ${seconds}s`)
    }

    private async createUpdateBearerCredentialsRequest(token: string): Promise<UpdateCredentialsParams> {
        const bearerCredentials = { token }
        const payload = new TextEncoder().encode(JSON.stringify({ data: bearerCredentials }))

        const jwt = await new jose.CompactEncrypt(payload)
            .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
            .encrypt(encryptionKey)

        return {
            data: jwt,
            metadata: {
                sso: {
                    startUrl: AuthUtil.instance.startUrl,
                },
            },
            encrypted: true,
        }
    }

    private async createUpdateIamCredentialsRequest(credentials: any): Promise<UpdateCredentialsParams> {
        // Extract IAM credentials structure
        const iamCredentials = {
            accessKeyId: credentials.accessKeyId,
            secretAccessKey: credentials.secretAccessKey,
            sessionToken: credentials.sessionToken,
            expiration: credentials.expiration,
        }
        const payload = new TextEncoder().encode(JSON.stringify({ data: iamCredentials }))

        const jwt = await new jose.CompactEncrypt(payload)
            .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
            .encrypt(encryptionKey)

        return {
            data: jwt,
            // Omit metadata for IAM credentials since startUrl is undefined for non-SSO connections
            encrypted: true,
        }
    }
}
