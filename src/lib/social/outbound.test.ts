import { describe, expect, it } from 'vitest'
import { buildSendApiMessages, socialOutboundPreview, splitText } from './outbound'

describe('buildSendApiMessages', () => {
  it('sends plain text as-is', () => {
    expect(buildSendApiMessages({ kind: 'text', text: 'hello' }, 'messenger')).toEqual([{ text: 'hello' }])
  })

  it('splits text over the channel limit', () => {
    const long = 'a '.repeat(700) // 1400 chars
    expect(buildSendApiMessages({ kind: 'text', text: long }, 'messenger')).toHaveLength(1)
    const ig = buildSendApiMessages({ kind: 'text', text: long }, 'instagram')
    expect(ig).toHaveLength(2)
    for (const m of ig) expect((m.text as string).length).toBeLessThanOrEqual(1000)
  })

  it('turns media + caption into an attachment followed by text', () => {
    const out = buildSendApiMessages(
      { kind: 'media', mediaKind: 'document', url: 'https://x/y.pdf', caption: 'Brochure' },
      'messenger',
    )
    expect(out).toEqual([
      { attachment: { type: 'file', payload: { url: 'https://x/y.pdf', is_reusable: false } } },
      { text: 'Brochure' },
    ])
  })

  it('turns WhatsApp reply buttons into quick replies carrying the button id', () => {
    const [m] = buildSendApiMessages(
      {
        kind: 'buttons',
        body: 'Pick one',
        header: 'Hi',
        buttons: [
          { id: 'a', title: 'Corporate training packages' },
          { id: 'b', title: 'Talk to us' },
        ],
      },
      'instagram',
    )
    expect(m.text).toBe('Hi\n\nPick one')
    expect(m.quick_replies).toEqual([
      { content_type: 'text', title: 'Corporate training …', payload: 'a' },
      { content_type: 'text', title: 'Talk to us', payload: 'b' },
    ])
  })

  it('flattens list rows into at most 13 quick replies', () => {
    const rows = Array.from({ length: 15 }, (_, i) => ({ id: `r${i}`, title: `Row ${i}` }))
    const [m] = buildSendApiMessages(
      { kind: 'list', body: 'Menu', sections: [{ title: 'A', rows: rows.slice(0, 8) }, { title: 'B', rows: rows.slice(8) }] },
      'messenger',
    )
    expect((m.quick_replies as unknown[]).length).toBe(13)
  })
})

describe('splitText / preview', () => {
  it('always returns at least one chunk', () => {
    expect(splitText('', 10)).toEqual([''])
  })
  it('previews media by caption or kind', () => {
    expect(socialOutboundPreview({ kind: 'media', mediaKind: 'image', url: 'u' })).toBe('[image]')
  })
})
