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
import { onceChanged, onceChangedWithComparator } from 'aws-core-vscode/utils'
import { getLogger, globals, oneMinute, isSageMaker } from 'aws-core-vscode/shared'
import { isSsoConnection, isIamConnection, areCredentialsEqual } from 'aws-core-vscode/auth'

export const encryptionKey = crypto.randomBytes(32)

/** Longest wait between background token refresh attempts after repeated failures. */
const maxTokenRefreshBackoff = 5 * oneMinute

/** Whether `now` is before `until`. A wait longer than the maximum backoff means the system clock moved back. */
function isWaiting(until: number, now: number): boolean {
    return until > now && until - now <= maxTokenRefreshBackoff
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
    /** Counts resets, so that an attempt that fails after a reset does not restore the wait. */
    #tokenRefreshResets = 0
    /** Until this time, the running background attempt blocks the next one. 0 while none runs. */
    #tokenRefreshTimeout = 0

    constructor(
        private readonly client: BaseLanguageClient,
        private readonly authUtil: AuthUtil = AuthUtil.instance
    ) {}

    /**
     * @param force bypass memoization, forcefully update the bearer token, and end any background refresh backoff
     */
    async refreshConnection(force: boolean = false) {
        if (force) {
            this.resetTokenRefreshBackoff()
        }
        const activeConnection = this.authUtil.conn
        if (this.authUtil.isConnectionValid()) {
            if (isSsoConnection(activeConnection)) {
                // Existing SSO path
                const token = await this.authUtil.getBearerToken()
                await (force ? this._updateBearerToken(token) : this.updateBearerToken(token))
            } else if (isSageMaker() && isIamConnection(activeConnection)) {
                // New SageMaker IAM path
                const credentials = await this.authUtil.getCredentials()
                await (force ? this._updateIamCredentials(credentials) : this.updateIamCredentials(credentials))
            }
        }
    }

    async logRefreshError(e: unknown) {
        const err = e as Error
        this.#logErrorIfChanged(`Unable to update bearer token: ${err.name}:${err.message}`)
    }

    public updateBearerToken = onceChanged(this._updateBearerToken.bind(this))
    private async _updateBearerToken(token: string) {
        const request = await this.createUpdateBearerCredentialsRequest(token)

        // "aws/credentials/token/update"
        // https://github.com/aws/language-servers/blob/44d81f0b5754747d77bda60b40cc70950413a737/core/aws-lsp-core/src/credentials/credentialsProvider.ts#L27
        await this.client.sendRequest(bearerCredentialsUpdateRequestType.method, request)

        this.client.info(`UpdateBearerToken: ${JSON.stringify(request)}`)
    }

    public updateIamCredentials = onceChangedWithComparator(
        this._updateIamCredentials.bind(this),
        ([prevCreds], [currentCreds]) => areCredentialsEqual(prevCreds, currentCreds)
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
     * Returns the background token refresh to the `pollingTime` cadence, e.g. after the user signs in.
     */
    public resetTokenRefreshBackoff() {
        this.#tokenRefreshBackoff = 0
        this.#nextTokenRefreshTime = 0
        this.#tokenRefreshResets++
    }

    /**
     * Ends the background refresh backoff when the active connection changes, or when a JSON file in the SSO cache
     * folder is created or changed (e.g. a token saved by a login, another caller or another window), so that the next
     * tick uses the new connection or token.
     */
    public resetTokenRefreshBackoffOnAuthChange(): vscode.Disposable {
        const reset = () => this.resetTokenRefreshBackoff()
        return vscode.Disposable.from(
            this.authUtil.auth.onDidChangeActiveConnection(reset),
            // Amazon Q can switch to a stored connection without a core active connection change.
            this.authUtil.secondaryAuth.onDidChangeActiveConnection(reset),
            this.authUtil.auth.cacheWatcher.onDidCreate(reset),
            this.authUtil.auth.cacheWatcher.onDidChange(reset)
        )
    }

    /**
     * Refreshes the connection every `pollingTime` ms. A failed attempt may have made a token refresh network call,
     * so after consecutive failures the next attempt waits 2 * `pollingTime`, doubling up to 5 minutes.
     */
    public startTokenRefreshInterval(pollingTime: number = oneMinute / 2) {
        const interval = globals.clock.setInterval(async () => {
            const now = globals.clock.Date.now()
            // Let an attempt that outlasts the interval settle, so one failure counts once, for up to 5 minutes.
            if (isWaiting(this.#tokenRefreshTimeout, now) || isWaiting(this.#nextTokenRefreshTime, now)) {
                return
            }
            const timeout = now + maxTokenRefreshBackoff
            this.#tokenRefreshTimeout = timeout
            const resets = this.#tokenRefreshResets
            try {
                await this.refreshConnection()
                if (this.#tokenRefreshBackoff !== 0) {
                    this.#logBackoff('succeeded', pollingTime)
                }
                this.resetTokenRefreshBackoff()
            } catch (e) {
                // After a reset during the attempt, e.g. for a token saved meanwhile, the next tick tries again.
                if (resets === this.#tokenRefreshResets) {
                    const backoff = Math.min(2 * (this.#tokenRefreshBackoff || pollingTime), maxTokenRefreshBackoff)
                    if (backoff !== this.#tokenRefreshBackoff) {
                        this.#logBackoff('failed', backoff)
                    }
                    this.#tokenRefreshBackoff = backoff
                    this.#nextTokenRefreshTime = globals.clock.Date.now() + backoff
                }
                await this.logRefreshError(e)
            } finally {
                if (this.#tokenRefreshTimeout === timeout) {
                    this.#tokenRefreshTimeout = 0
                }
            }
        }, pollingTime)
        return interval
    }

    #logBackoff(result: 'failed' | 'succeeded', nextAttempt: number) {
        getLogger('amazonqLsp').info(`Background token refresh ${result}, next attempt in ${nextAttempt / 1000}s`)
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
