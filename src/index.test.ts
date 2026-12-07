import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Payload, SendEmailOptions } from 'payload'

import { eusendAdapter, type EusendAdapterArgs } from './index'

type SentPayload = Record<string, unknown>

const ARGS: EusendAdapterArgs = {
  apiKey: 'eu_test_key',
  defaultFromAddress: 'hello@example.com',
  defaultFromName: 'Example',
}

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
})

/** Stub the API and return what the adapter put on the wire. */
function captureSend(
  message: SendEmailOptions,
  args: Partial<EusendAdapterArgs> = {},
  response: { status?: number; body?: unknown } = {},
): Promise<SentPayload> {
  let sent: SentPayload | undefined

  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent = JSON.parse(String(init.body)) as SentPayload
    return new Response(JSON.stringify(response.body ?? { id: 'email_1' }), {
      status: response.status ?? 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  const adapter = eusendAdapter({ ...ARGS, ...args })({ payload: {} as Payload })

  return adapter.sendEmail(message).then(() => {
    if (!sent) throw new Error('no request was made')
    return sent
  })
}

describe('recipients', () => {
  test('passes strings through and falls back to the configured sender', async () => {
    const sent = await captureSend({ to: 'user@example.com', subject: 'Hi', html: '<p>Hi</p>' })

    expect(sent.to).toEqual(['user@example.com'])
    expect(sent.from).toBe('Example <hello@example.com>')
    expect(sent.subject).toBe('Hi')
    expect(sent.html).toBe('<p>Hi</p>')
  })

  test('formats address objects and flattens arrays', async () => {
    const sent = await captureSend({
      from: { name: 'Support', address: 'support@example.com' },
      to: ['a@example.com', { name: 'Bee', address: 'b@example.com' }],
      cc: { name: '', address: 'c@example.com' },
      replyTo: 'reply@example.com',
    })

    expect(sent.from).toBe('Support <support@example.com>')
    expect(sent.to).toEqual(['a@example.com', 'Bee <b@example.com>'])
    expect(sent.cc).toEqual(['c@example.com'])
    expect(sent.reply_to).toEqual(['reply@example.com'])
  })

  test('omits cc and bcc rather than leaving them empty', async () => {
    const sent = await captureSend({ to: 'user@example.com' })

    expect('cc' in sent).toBe(false)
    expect('bcc' in sent).toBe(false)
  })

  test('a message with no recipient fails before it reaches the API', () => {
    expect(captureSend({ to: [] })).rejects.toThrow(/no recipient/i)
  })

  test('overrideRecipientAddress drops the real cc and bcc with the real to', async () => {
    const sent = await captureSend(
      { to: 'user@example.com', cc: 'boss@example.com', bcc: 'audit@example.com' },
      { overrideRecipientAddress: 'staging@example.com' },
    )

    expect(sent.to).toEqual(['staging@example.com'])
    expect(sent.cc).toBeUndefined()
    expect(sent.bcc).toBeUndefined()
  })
})

describe('body and headers', () => {
  test('decodes a Buffer body', async () => {
    const sent = await captureSend({
      to: 'user@example.com',
      html: Buffer.from('<p>bytes</p>'),
      text: Buffer.from('bytes'),
    })

    expect(sent.html).toBe('<p>bytes</p>')
    expect(sent.text).toBe('bytes')
  })

  test('refuses a stream body instead of sending a blank email', () => {
    const stream = { pipe: () => {} } as unknown as string
    expect(captureSend({ to: 'user@example.com', html: stream })).rejects.toThrow(/html body/i)
  })

  test('maps both header forms', async () => {
    const fromObject = await captureSend({
      to: 'user@example.com',
      headers: { 'X-Entity': 'invoice', 'X-List': ['a', 'b'] },
    })
    expect(fromObject.headers).toEqual({ 'X-Entity': 'invoice', 'X-List': 'a, b' })

    const fromArray = await captureSend({
      to: 'user@example.com',
      headers: [{ key: 'X-Entity', value: 'invoice' }],
    })
    expect(fromArray.headers).toEqual({ 'X-Entity': 'invoice' })
  })

  test('applies the adapter-level tags and tracking to every send', async () => {
    const sent = await captureSend(
      { to: 'user@example.com' },
      { tags: { source: 'payload' }, trackOpens: false, trackClicks: true },
    )

    expect(sent.tags).toEqual({ source: 'payload' })
    expect(sent.track_opens).toBe(false)
    expect(sent.track_clicks).toBe(true)
  })
})

describe('attachments', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eusend-payload-'))
  afterAll(() => rmSync(dir, { force: true, recursive: true }))

  test('sends raw bytes as base64', async () => {
    const sent = await captureSend({
      to: 'user@example.com',
      attachments: [
        { filename: 'a.txt', content: Buffer.from('hello'), contentType: 'text/plain' },
      ],
    })

    expect(sent.attachments).toEqual([
      {
        filename: 'a.txt',
        content: Buffer.from('hello').toString('base64'),
        path: undefined,
        content_type: 'text/plain',
        content_id: undefined,
      },
    ])
  })

  test('encodes a plain string body but leaves a declared base64 one alone', async () => {
    const utf8 = await captureSend({
      to: 'user@example.com',
      attachments: [{ filename: 'a.txt', content: 'hello' }],
    })
    expect((utf8.attachments as { content: string }[])[0]?.content).toBe(
      Buffer.from('hello').toString('base64'),
    )

    const base64 = await captureSend({
      to: 'user@example.com',
      attachments: [{ filename: 'a.txt', content: 'aGVsbG8=', encoding: 'base64' }],
    })
    expect((base64.attachments as { content: string }[])[0]?.content).toBe('aGVsbG8=')
  })

  test('hands a URL to the API and derives the filename from it', async () => {
    const sent = await captureSend({
      to: 'user@example.com',
      attachments: [{ path: 'https://example.com/files/invoice%201.pdf?v=2' }],
    })

    expect(sent.attachments).toEqual([
      {
        filename: 'invoice 1.pdf',
        content: undefined,
        path: 'https://example.com/files/invoice%201.pdf?v=2',
        content_type: undefined,
        content_id: undefined,
      },
    ])
  })

  test('reads a local path, which the API cannot resolve on its own', async () => {
    const file = join(dir, 'report.csv')
    writeFileSync(file, 'col\n1\n')

    const sent = await captureSend({
      to: 'user@example.com',
      attachments: [{ path: file, cid: 'report' }],
    })

    expect((sent.attachments as { filename: string; content: string }[])[0]).toMatchObject({
      filename: 'report.csv',
      content: Buffer.from('col\n1\n').toString('base64'),
      content_id: 'report',
    })
  })

  test('a missing local file names the attachment it failed on', () => {
    expect(
      captureSend({
        to: 'user@example.com',
        attachments: [{ path: join(dir, 'nope.pdf') }],
      }),
    ).rejects.toThrow(/Could not read attachment "nope.pdf"/)
  })

  test('decodes a data URI and takes its media type', async () => {
    const sent = await captureSend({
      to: 'user@example.com',
      attachments: [{ filename: 'pixel.png', path: 'data:image/png;base64,aGVsbG8=' }],
    })

    expect((sent.attachments as { content: string; content_type: string }[])[0]).toMatchObject({
      content: 'aGVsbG8=',
      content_type: 'image/png',
    })
  })

  test('decodes a data URI that carries parameters', async () => {
    const sent = await captureSend({
      to: 'user@example.com',
      attachments: [{ filename: 'note.txt', path: 'data:text/plain;charset=utf-8,hello%20world' }],
    })

    expect((sent.attachments as { content: string; content_type: string }[])[0]).toMatchObject({
      content: Buffer.from('hello world').toString('base64'),
      content_type: 'text/plain',
    })
  })

  test('an attachment with no filename to derive is rejected', () => {
    expect(
      captureSend({ to: 'user@example.com', attachments: [{ content: 'x' }] }),
    ).rejects.toThrow(/missing a filename/i)
  })
})

describe('failures', () => {
  test('an API error becomes a throw carrying the status and code', async () => {
    const promise = captureSend(
      { to: 'user@example.com' },
      {},
      { status: 403, body: { error: 'Domain not verified', code: 'DOMAIN_NOT_VERIFIED' } },
    )

    await expect(promise).rejects.toThrow(/DOMAIN_NOT_VERIFIED - Domain not verified/)
    await expect(promise).rejects.toMatchObject({ status: 403 })
  })
})

describe('retries', () => {
  const failThenSucceed = (calls: { count: number; keys: (string | null)[] }) =>
    (async (_url: string, init: RequestInit) => {
      calls.count++
      calls.keys.push(new Headers(init.headers).get('Idempotency-Key'))
      if (calls.count === 1) {
        return new Response(
          JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'boom' } }),
          {
            status: 503,
            headers: { 'content-type': 'application/json' },
          },
        )
      }
      return new Response(JSON.stringify({ id: 'email_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

  test('retries a 5xx with the same idempotency key', async () => {
    const calls = { count: 0, keys: [] as (string | null)[] }
    globalThis.fetch = failThenSucceed(calls)

    const adapter = eusendAdapter(ARGS)({ payload: {} as Payload })
    await adapter.sendEmail({ to: 'user@example.com', subject: 'Hi', html: '<p>Hi</p>' })

    expect(calls.count).toBe(2)
    expect(calls.keys[0]).toBeTruthy()
    expect(calls.keys[1]).toBe(calls.keys[0])
  })

  test('maxRetries: 0 turns retries off', async () => {
    const calls = { count: 0, keys: [] as (string | null)[] }
    globalThis.fetch = failThenSucceed(calls)

    const adapter = eusendAdapter({ ...ARGS, maxRetries: 0 })({ payload: {} as Payload })

    await expect(
      adapter.sendEmail({ to: 'user@example.com', subject: 'Hi', html: '<p>Hi</p>' }),
    ).rejects.toThrow()
    expect(calls.count).toBe(1)
  })
})
