import type { EmailAdapter, SendEmailOptions } from 'payload'
import type {
  Attachment,
  SendEmailOptions as EusendSendEmailOptions,
  SendEmailResponse,
} from '@eusend_dev/sdk'

import { APIError } from 'payload'
import { Eusend } from '@eusend_dev/sdk'

type NodemailerAttachment = NonNullable<SendEmailOptions['attachments']>[number]

export type EusendAdapterArgs = {
  apiKey: string
  defaultFromAddress: string
  defaultFromName: string
  /** Override the API host. Only useful against a staging deployment. */
  baseUrl?: string
  /**
   * How many times a failed send is retried. Default 2; 0 turns retries off. A rate limit, a
   * network failure or a 5xx is retried, and each send carries an idempotency key, so a retry
   * is never delivered twice.
   */
  maxRetries?: number
  /**
   * Send every message to this address instead of its real recipients. Useful on a staging
   * environment. `cc` and `bcc` are dropped along with the real `to` — copying the customer
   * on a message that was redirected away from them defeats the point.
   */
  overrideRecipientAddress?: string
  /**
   * Tags applied to every message this adapter sends, e.g. `{ source: 'payload' }`. They
   * filter the eusend email log and are returned on the webhook events for the send.
   */
  tags?: EusendSendEmailOptions['tags']
  trackOpens?: boolean
  trackClicks?: boolean
}

type EusendEmailAdapter = EmailAdapter<SendEmailResponse>

/**
 * Email adapter for [eusend](https://eusend.dev) — sends through the REST API rather than
 * SMTP, so it works on serverless the way `@payloadcms/email-nodemailer` does not.
 */
export const eusendAdapter = (args: EusendAdapterArgs): EusendEmailAdapter => {
  const { apiKey, baseUrl, defaultFromAddress, defaultFromName, maxRetries } = args

  const adapter: EusendEmailAdapter = () => {
    const client = new Eusend(apiKey, { baseUrl, maxRetries })

    return {
      name: 'eusend',
      defaultFromAddress,
      defaultFromName,
      sendEmail: async (message) => {
        const { data, error } = await client.emails.send(await toEusendMessage(message, args))

        // The SDK reports failures in the result rather than throwing, so an unchecked call
        // would return `null` and look like a successful send to Payload.
        if (error) {
          throw new APIError(
            `Error sending email: ${error.name} - ${error.message}`,
            error.statusCode ?? 500,
          )
        }

        return data
      },
    }
  }

  return adapter
}

async function toEusendMessage(
  message: SendEmailOptions,
  args: EusendAdapterArgs,
): Promise<EusendSendEmailOptions> {
  const override = args.overrideRecipientAddress
  const to = override ? [override] : normalizeAddresses(message.to)

  if (to.length === 0) {
    throw new APIError('Cannot send an email with no recipient', 400)
  }

  return {
    from:
      normalizeAddresses(message.from)[0] ?? `${args.defaultFromName} <${args.defaultFromAddress}>`,
    to,
    cc: override ? undefined : optional(normalizeAddresses(message.cc)),
    bcc: override ? undefined : optional(normalizeAddresses(message.bcc)),
    replyTo: optional(normalizeAddresses(message.replyTo)),
    subject: message.subject,
    html: toBody(message.html, 'html'),
    text: toBody(message.text, 'text'),
    headers: toHeaders(message.headers),
    attachments: await toAttachments(message.attachments),
    tags: args.tags,
    trackOpens: args.trackOpens,
    trackClicks: args.trackClicks,
  }
}

/**
 * Flatten nodemailer's address shapes — a string, an `{ name, address }` object, or an array
 * mixing both — into the `Name <address>` strings the eusend API takes. Narrowed at runtime
 * rather than by type, because the exact union differs between nodemailer majors.
 */
function normalizeAddresses(value: unknown): string[] {
  if (value == null) return []
  if (Array.isArray(value)) return value.flatMap((entry) => normalizeAddresses(entry))
  if (typeof value === 'string') return value.trim() ? [value] : []

  if (typeof value === 'object' && 'address' in value) {
    const { address, name } = value as { address?: unknown; name?: unknown }
    if (typeof address !== 'string' || !address) return []
    return [typeof name === 'string' && name ? `${name} <${address}>` : address]
  }

  return []
}

function optional(addresses: string[]): string[] | undefined {
  return addresses.length > 0 ? addresses : undefined
}

function toBody(value: unknown, field: 'html' | 'text'): string | undefined {
  if (value == null) return undefined
  if (typeof value === 'string') return value
  if (value instanceof Uint8Array) return new TextDecoder().decode(value)

  // Silently dropping the body would send a blank email that looks delivered.
  throw new APIError(`Unsupported ${field} body — pass a string or a Buffer, not a stream.`, 400)
}

function toHeaders(headers: SendEmailOptions['headers']): Record<string, string> | undefined {
  if (!headers) return undefined

  const entries: [string, string][] = []
  const add = (key: string, value: unknown) => {
    if (value == null) return
    if (Array.isArray(value)) return entries.push([key, value.join(', ')])
    // Nodemailer's `{ prepared: true, value }` form, for a header it must not re-encode.
    if (typeof value === 'object' && 'value' in value) {
      return entries.push([key, String((value as { value: unknown }).value)])
    }
    entries.push([key, String(value)])
  }

  if (Array.isArray(headers)) {
    for (const header of headers) add(header.key, header.value)
  } else {
    for (const [key, value] of Object.entries(headers)) add(key, value)
  }

  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

function toAttachments(
  attachments: SendEmailOptions['attachments'],
): Promise<Attachment[] | undefined> {
  if (!attachments || attachments.length === 0) return Promise.resolve(undefined)
  return Promise.all(attachments.map((attachment) => toAttachment(attachment)))
}

async function toAttachment(attachment: NodemailerAttachment): Promise<Attachment> {
  const source = toPathString(attachment.path)
  const filename = attachment.filename || filenameFrom(source)

  if (!filename) {
    throw new APIError('Attachment is missing a filename', 400)
  }

  const common = {
    filename,
    contentType: attachment.contentType,
    contentId: attachment.cid,
  }

  if (attachment.content != null) {
    return {
      ...common,
      content: toAttachmentContent(attachment.content, attachment.encoding, filename),
    }
  }

  if (source) {
    // A URL is handed to the API, which fetches it at send time. The other two forms
    // nodemailer accepts under `path` mean nothing to the API and are resolved here — a
    // config ported from `@payloadcms/email-nodemailer` will be using the local one.
    if (/^https?:\/\//i.test(source)) return { ...common, path: source }

    if (source.startsWith('data:')) {
      const { content, contentType } = parseDataUri(source, filename)
      return { ...common, contentType: common.contentType ?? contentType, content }
    }

    return { ...common, content: await readLocalFile(source, filename) }
  }

  throw new APIError(`Attachment "${filename}" has neither content nor a path`, 400)
}

const BUFFER_ENCODINGS = [
  'ascii',
  'base64',
  'base64url',
  'binary',
  'hex',
  'latin1',
  'ucs2',
  'ucs-2',
  'utf8',
  'utf-8',
  'utf16le',
  'utf-16le',
] as const

function toAttachmentContent(
  content: unknown,
  encoding: string | undefined,
  filename: string,
): string | Uint8Array {
  if (typeof content === 'string') {
    // The eusend SDK sends a string through as base64, while nodemailer reads one in
    // `encoding` (utf-8 unless told otherwise). Decoding anything else here is what keeps a
    // plain-text or hex attachment from arriving as gibberish.
    if (encoding === 'base64') return content
    const from = BUFFER_ENCODINGS.find((candidate) => candidate === encoding) ?? 'utf8'
    return Buffer.from(content, from)
  }

  if (content instanceof Uint8Array) return content

  throw new APIError(`Attachment "${filename}" content must be a string or a Buffer`, 400)
}

async function readLocalFile(path: string, filename: string): Promise<Uint8Array> {
  // Imported lazily so a deployment that only ever attaches URLs or in-memory buffers never
  // pulls node:fs in — the adapter otherwise runs on anything with `fetch`.
  const { readFile } = await import('node:fs/promises')

  try {
    return await readFile(path.startsWith('file:') ? new URL(path) : path)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new APIError(`Could not read attachment "${filename}" at ${path}: ${reason}`, 400)
  }
}

function toPathString(value: unknown): string | undefined {
  if (typeof value === 'string') return value || undefined
  if (value && typeof value === 'object' && 'href' in value) {
    const { href } = value as { href?: unknown }
    return typeof href === 'string' ? href : undefined
  }
  return undefined
}

/** Parse a `data:` URI, the third thing nodemailer accepts as an attachment `path`. */
function parseDataUri(
  source: string,
  filename: string,
): { content: string | Uint8Array; contentType?: string } {
  // The parameter list is matched as a whole rather than looking for `;base64` directly:
  // `data:text/plain;charset=utf-8,hi` is a valid URI, and a regex expecting base64 to be the
  // only parameter rejects it as malformed.
  const match = /^data:([^,;]*)((?:;[^,;]*)*),([\s\S]*)$/.exec(source)
  if (!match) throw new APIError(`Attachment "${filename}" has a malformed data URI`, 400)

  const [, mediaType, parameters, payload = ''] = match
  const isBase64 = (parameters ?? '').split(';').includes('base64')

  return {
    contentType: mediaType || undefined,
    content: isBase64 ? payload : Buffer.from(decodeURIComponent(payload), 'utf8'),
  }
}

function filenameFrom(source: string | undefined): string | undefined {
  // A data URI's tail is the payload, not a name — deriving from it would attach a file
  // called "iVBORw0KGgo…".
  if (!source || source.startsWith('data:')) return undefined

  const last = (source.split(/[?#]/)[0] ?? '').split(/[\\/]/).pop()
  if (!last) return undefined

  try {
    return decodeURIComponent(last)
  } catch {
    return last
  }
}
