/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { escape as escapeHtml } from 'lodash'
import { LicenseUtil } from '../../codewhisperer/util/licenseUtil'
import { parseWebLink } from '../../shared/utilities/vsCodeUtils'

export interface CodeReference {
    licenseName?: string
    repository?: string
    url?: string
    recommendationContentSpan?: {
        start?: number
        end?: number
    }
}

// Currently importing ChatItemType in Mynah UI from the vscode side causes an error
// TODO remove this once the import stops failing
export type ChatItemType =
    | 'prompt'
    | 'system-prompt'
    | 'ai-prompt'
    | 'answer'
    | 'answer-stream'
    | 'answer-part'
    | 'code-result'

/** Link to `url` with `text` as its label, or only the label if `url` is not an http(s) link. */
function toLink(url: string | undefined, text: string | undefined): string {
    const label = escapeHtml(`${text}`)
    const href = url?.trim()
    return href !== undefined && parseWebLink(href)
        ? `<a href="${escapeHtml(href)}" target="_blank">${label}</a>`
        : label
}

export const referenceLogText = (reference: CodeReference) =>
    `[${new Date().toLocaleString()}] Accepted recommendation from Amazon Q. Code provided with reference under ${toLink(
        LicenseUtil.getLicenseHtml(reference.licenseName),
        reference.licenseName
    )} license from repository ${toLink(reference.url, reference.repository)}.<br><br>`
