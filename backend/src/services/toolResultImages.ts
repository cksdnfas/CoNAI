import sharp from 'sharp'

/** The picture formats every chat provider reads. */
const MODEL_IMAGE_FORMATS = new Set(['png', 'jpeg', 'webp', 'gif'])

/**
 * Image parts from tools CoNAI does not write (external MCP servers, plugins), checked by their bytes: a wrong type is
 * corrected, and what is no picture (an HTML error page sent as image/png) becomes a note. Providers refuse such an
 * image with a 400 that fails the whole reply, and every later one of a session that kept it.
 */
export async function checkToolImages<T extends { type: string }>(content: T[]): Promise<Array<T | { type: 'text'; text: string }>> {
  return Promise.all(content.map(async (part) => {
    if (part.type !== 'image') return part
    const { data } = part as { data?: unknown }
    const bytes = Buffer.from(typeof data === 'string' ? data : '', 'base64')
    // Async, so what sharp throws at once (an empty buffer) is caught too.
    const format = await (async () => (await sharp(bytes).metadata()).format)().catch(() => undefined)
    if (format && MODEL_IMAGE_FORMATS.has(format)) return { ...part, data: bytes.toString('base64'), mimeType: `image/${format}` }
    const html = /^\s*<(?:!doctype\s+html|html|head|body)\b/i.test(bytes.toString('utf8', 0, 512).replace(/^\uFEFF/, ''))
    return { type: 'text' as const, text: `(Image left out: the tool sent ${html ? 'an HTML page' : 'data that is not a readable PNG, JPEG, WebP or GIF'} as an image. There is no picture to look at; do not describe one.)` }
  }))
}
