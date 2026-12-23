// Tell: one plain Telegram message. Never throws; a failed notice must not turn
// a good edition into a failed run.

export async function tell(message, { env = process.env, fetchImpl = fetch, log = console.log, shadow = false } = {}) {
  const text = `${shadow ? '[shadow] ' : ''}${message}`.slice(0, 3500)
  log(`tell: ${text}`)
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return { sent: false, reason: 'telegram not configured' }
  try {
    const response = await fetchImpl(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: false }),
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) return { sent: false, reason: `telegram HTTP ${response.status}` }
    return { sent: true }
  } catch (error) {
    // The URL holds the bot token: report the kind of failure, never the message.
    return { sent: false, reason: failure(error) }
  }
}

// The kind of failure only: the error message can quote the token-bearing URL.
// A Node network code (ECONNRESET, ...) is safe and says why.
function failure(error) {
  const code = typeof error?.cause?.code === 'string' && /^[A-Z_]{2,40}$/.test(error.cause.code) ? ` ${error.cause.code}` : ''
  return `telegram ${error?.name || 'Error'}${code}`
}

// One photo with a caption (Telegram allows 1024 caption characters). Never throws.
export async function sendPhoto({ image, type = 'image/jpeg', caption }, { env = process.env, fetchImpl = fetch, log = console.log, shadow = false } = {}) {
  const text = `${shadow ? '[shadow] ' : ''}${caption}`.slice(0, 1024)
  log(`tell (photo, ${image.length} bytes): ${text}`)
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return { sent: false, reason: 'telegram not configured' }
  try {
    const form = new FormData()
    form.append('chat_id', String(env.TELEGRAM_CHAT_ID))
    form.append('photo', new Blob([image], { type }), type === 'image/png' ? 'frontpage.png' : 'frontpage.jpg')
    form.append('caption', text)
    const response = await fetchImpl(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendPhoto`, {
      method: 'POST', body: form, signal: AbortSignal.timeout(60_000),
    })
    if (!response.ok) return { sent: false, reason: `telegram HTTP ${response.status}` }
    return { sent: true }
  } catch (error) {
    return { sent: false, reason: failure(error) }
  }
}

// Two to ten photos as one album; the caption rides on the first photo.
// Never throws.
export async function sendAlbum({ photos, caption }, { env = process.env, fetchImpl = fetch, log = console.log, shadow = false } = {}) {
  const text = `${shadow ? '[shadow] ' : ''}${caption}`.slice(0, 1024)
  log(`tell (album, ${photos.map((photo) => `${photo.image.length} bytes`).join(' + ')}): ${text}`)
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return { sent: false, reason: 'telegram not configured' }
  try {
    const names = photos.map((photo, i) => `photo${i + 1}.${photo.type === 'image/png' ? 'png' : 'jpg'}`)
    const form = new FormData()
    form.append('chat_id', String(env.TELEGRAM_CHAT_ID))
    form.append('media', JSON.stringify(names.map((name, i) => ({ type: 'photo', media: `attach://${name}`, ...(i === 0 ? { caption: text } : {}) }))))
    photos.forEach((photo, i) => form.append(names[i], new Blob([photo.image], { type: photo.type }), names[i]))
    const response = await fetchImpl(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMediaGroup`, {
      method: 'POST', body: form, signal: AbortSignal.timeout(90_000),
    })
    if (!response.ok) return { sent: false, reason: `telegram HTTP ${response.status}` }
    return { sent: true }
  } catch (error) {
    return { sent: false, reason: failure(error) }
  }
}
