/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert'
import sinon from 'sinon'
import * as vscode from 'vscode'
import { ProxyUtil } from '../../../shared/utilities/proxyUtil'

describe('ProxyUtil.getCertificateAuthorityPath', function () {
    afterEach(function () {
        sinon.restore()
    })

    function stubProxySettings(values: { globalValue?: string; workspaceValue?: string }) {
        sinon.stub(vscode.workspace, 'getConfiguration').returns({
            inspect: (key: string) =>
                key === 'proxy.certificateAuthority'
                    ? { key: 'amazonQ.proxy.certificateAuthority', ...values }
                    : undefined,
        } as unknown as vscode.WorkspaceConfiguration)
    }

    it('returns the path from user settings', function () {
        stubProxySettings({ globalValue: '/certs/ca.pem' })

        assert.strictEqual(ProxyUtil.getCertificateAuthorityPath(), '/certs/ca.pem')
    })

    it('reads the path itself, not the amazonQ.proxy object', function () {
        const inspect = sinon
            .stub()
            .returns({ key: 'amazonQ.proxy.certificateAuthority', globalValue: '/certs/ca.pem' })
        sinon
            .stub(vscode.workspace, 'getConfiguration')
            .returns({ inspect } as unknown as vscode.WorkspaceConfiguration)

        assert.strictEqual(ProxyUtil.getCertificateAuthorityPath(), '/certs/ca.pem')
        assert.deepStrictEqual(inspect.firstCall.args, ['proxy.certificateAuthority'])
    })

    it('does not read the path from workspace settings', function () {
        stubProxySettings({ workspaceValue: '/workspace/ca.pem' })

        assert.strictEqual(ProxyUtil.getCertificateAuthorityPath(), undefined)
    })

    it('returns undefined for an empty path', function () {
        stubProxySettings({ globalValue: '' })

        assert.strictEqual(ProxyUtil.getCertificateAuthorityPath(), undefined)
    })
})
