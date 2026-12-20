export interface WebSearchSnippet {
  title: string
  link: string
  snippet: string
  imageUrl?: string
}

export interface WebSearchBundle {
  query: string
  provider: 'serper' | 'duckduckgo' | 'none'
  snippets: WebSearchSnippet[]
  candidateImages: string[]
}

const TRUSTED_BOOK_IMAGE_DOMAINS = [
  'media-amazon.com',
  'images-na.ssl-images-amazon.com',
  'images-eu.ssl-images-amazon.com',
  'rukminim',
  'dcbookstore.com',
  'goodreads.com',
  'gr-assets.com',
  'books.google.com',
  'googleusercontent.com',
  'openlibrary.org',
  'keralabookstore.com',
  'indulekha.com',
  'mathrubhumi.com',
]

const STOCK_WATERMARK_DOMAINS = [
  'shutterstock.com',
  'istockphoto.com',
  'alamy.com',
  'gettyimages.com',
  'dreamstime.com',
  '123rf.com',
  'depositphotos.com',
  'vecteezy.com',
  'freepik.com',
  'stockcake.com',
]

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

/**
 * Decode common HTML entities in scraped snippets/titles
 */
function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Validate and normalize an HTTP(S) URL string
 */
export function normalizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.toLowerCase() === 'null' || trimmed.toLowerCase() === 'none') {
    return null
  }
  try {
    const normalized = trimmed.replace(/^http:\/\//i, 'https://')
    const parsed = new URL(normalized)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    if (/example\.com|placeholder\.com|duckduckgo\.com/i.test(parsed.hostname)) return null
    return parsed.toString()
  } catch {
    return null
  }
}

/**
 * Extract real destination URL from DuckDuckGo redirect links (/l/?uddg=...)
 */
function unwrapDuckDuckGoLink(rawHref: string): string | null {
  const cleaned = decodeHtmlEntities(rawHref)
  try {
    const fullUrl = cleaned.startsWith('//')
      ? `https:${cleaned}`
      : cleaned.startsWith('/')
      ? `https://duckduckgo.com${cleaned}`
      : cleaned
    const parsed = new URL(fullUrl)
    const uddg = parsed.searchParams.get('uddg')
    if (uddg) {
      return normalizeHttpUrl(decodeURIComponent(uddg))
    }
    return normalizeHttpUrl(fullUrl)
  } catch {
    return null
  }
}

/**
 * Verify that a URL returns HTTP 2xx with an image/* Content-Type.
 * Uses HEAD (3s timeout) and falls back to GET Range: bytes=0-1024 if HEAD returns 403/405.
 */
export async function isValidImageUrl(rawUrl: unknown): Promise<boolean> {
  const url = normalizeHttpUrl(rawUrl)
  if (!url) return false

  // Try fast HEAD request first
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 3000)
    const res = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Accept: 'image/*,*/*;q=0.8',
      },
      signal: controller.signal,
    })
    clearTimeout(timer)

    const contentType = (res.headers.get('content-type') || '').toLowerCase()
    if (res.ok && contentType.startsWith('image/')) {
      return true
    }

    // Some CDNs block HEAD requests (403/405) or omit headers on HEAD -> fall through to Range GET
    if (res.status !== 403 && res.status !== 405 && res.ok) {
      return false
    }
  } catch {
    // Fall through to lightweight Range GET check
  }

  // Fallback: GET with Range: bytes=0-1024
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 3000)
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Accept: 'image/*,*/*;q=0.8',
        Range: 'bytes=0-1024',
      },
      signal: controller.signal,
    })
    clearTimeout(timer)

    const contentType = (res.headers.get('content-type') || '').toLowerCase()
    try {
      await res.body?.cancel()
    } catch {
      // ignore stream cancel error
    }

    return res.ok && contentType.startsWith('image/')
  } catch {
    return false
  }
}

/**
 * Filter and score Serper image results for portrait/square book covers and reliable domains
 */
function rankSerperImages(images: Array<Record<string, any>>): string[] {
  const scored: Array<{ url: string; score: number }> = []
  const seen = new Set<string>()

  for (const item of images) {
    const candidates = [item.imageUrl, item.thumbnailUrl]
    for (const rawCandidate of candidates) {
      const url = normalizeHttpUrl(rawCandidate)
      if (!url || seen.has(url)) continue
      seen.add(url)

      const lowerUrl = url.toLowerCase()
      if (STOCK_WATERMARK_DOMAINS.some((domain) => lowerUrl.includes(domain))) {
        continue
      }

      const width = typeof item.imageWidth === 'number' ? item.imageWidth : 0
      const height = typeof item.imageHeight === 'number' ? item.imageHeight : 0

      // Skip tiny icons if dimensions are provided
      if (width > 0 && width < 150) {
        continue
      }

      let score = 0

      // Prioritize book cover portrait aspect ratio (height > width) or square
      if (height > 0 && width > 0) {
        if (height > width) score += 30
        else if (height >= width * 0.85) score += 10
        else score -= 10
      }

      // Prioritize trusted book/retailer domains
      if (TRUSTED_BOOK_IMAGE_DOMAINS.some((domain) => lowerUrl.includes(domain))) {
        score += 40
      }

      // Prefer full imageUrl over thumbnailUrl
      if (rawCandidate === item.imageUrl) {
        score += 5
      }

      scored.push({ url, score })
    }
  }

  scored.sort((a, b) => b.score - a.score)
  return scored.map((entry) => entry.url)
}

/**
 * Extract og:image or twitter:image meta tag URL from a product/book page HTML
 */
async function extractOgImageFromPage(pageUrl: string): Promise<string | null> {
  try {
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 3500)
    const res = await fetch(pageUrl, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml',
      },
      signal: controller.signal,
    })
    clearTimeout(timeoutId)

    if (!res.ok) return null
    const contentType = (res.headers.get('content-type') || '').toLowerCase()
    if (!contentType.includes('text/html')) return null

    const html = (await res.text()).slice(0, 40000)
    const ogMatch =
      html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i) ||
      html.match(/<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image["']/i)

    if (ogMatch?.[1]) {
      return normalizeHttpUrl(decodeHtmlEntities(ogMatch[1]))
    }
  } catch {
    // ignore fetch error
  }
  return null
}

export class WebSearchService {
  static isValidImageUrl = isValidImageUrl

  /**
   * Multi-strategy cover image fetcher:
   *   Strategy A: Serper Image Search using extracted title + author (or ISBN fallback)
   *   Strategy B: Open Graph (og:image / twitter:image) scraper on top organic links + OpenLibrary cover probe
   * Every candidate URL is validated via isValidImageUrl() before returning.
   */
  static async fetchBookCoverUrl(
    isbn: string,
    title?: string,
    authors?: string[],
    organicLinks: string[] = []
  ): Promise<string | null> {
    const cleanIsbn = isbn.replace(/[^0-9X]/gi, '').trim()
    const apiKey = (process.env.SERPER_API_KEY || '').trim()

    // Strategy A: Serper Image Search
    if (apiKey) {
      const primaryAuthor = Array.isArray(authors) && authors[0] ? authors[0].trim() : ''
      const cleanTitle = (title || '').trim()
      const imageQuery = cleanTitle
        ? `${cleanTitle} ${primaryAuthor} book cover`.replace(/\s+/g, ' ').trim()
        : `${cleanIsbn} book cover`

      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 6000)
        const imgRes = await fetch('https://google.serper.dev/images', {
          method: 'POST',
          headers: {
            'X-API-KEY': apiKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ q: imageQuery, num: 8 }),
          signal: controller.signal,
        })
        clearTimeout(timer)

        if (imgRes.ok) {
          const imgData = (await imgRes.json()) as { images?: Array<Record<string, any>> }
          if (Array.isArray(imgData.images) && imgData.images.length > 0) {
            const rankedCandidates = rankSerperImages(imgData.images)
            for (const candidate of rankedCandidates.slice(0, 6)) {
              if (await isValidImageUrl(candidate)) {
                console.info(`[WebSearchService] Cover image found via Serper Images: ${candidate}`)
                return candidate
              }
            }
          }
        } else {
          console.warn(`[WebSearchService] Serper Images returned status ${imgRes.status}`)
        }
      } catch (err) {
        console.warn('[WebSearchService] Serper Images search failed:', err)
      }
    }

    // Strategy B: Open Graph (og:image) Scraper Fallback on top 2-3 organic links
    const prioritizedLinks = [...organicLinks]
      .filter((link): link is string => typeof link === 'string' && link.trim().length > 0)
      .sort((a, b) => {
        const aTrusted = TRUSTED_BOOK_IMAGE_DOMAINS.some((d) => a.toLowerCase().includes(d)) ? 1 : 0
        const bTrusted = TRUSTED_BOOK_IMAGE_DOMAINS.some((d) => b.toLowerCase().includes(d)) ? 1 : 0
        return bTrusted - aTrusted
      })
      .slice(0, 3)

    for (const pageUrl of prioritizedLinks) {
      const ogImage = await extractOgImageFromPage(pageUrl)
      if (ogImage && !STOCK_WATERMARK_DOMAINS.some((d) => ogImage.toLowerCase().includes(d))) {
        if (await isValidImageUrl(ogImage)) {
          console.info(`[WebSearchService] Cover image found via og:image (${pageUrl}): ${ogImage}`)
          return ogImage
        }
      }
    }

    // Final quick probe: OpenLibrary Covers API (non-default image check)
    if (cleanIsbn) {
      const olCover = `https://covers.openlibrary.org/b/isbn/${cleanIsbn}-L.jpg?default=false`
      if (await isValidImageUrl(olCover)) {
        const cleanCover = `https://covers.openlibrary.org/b/isbn/${cleanIsbn}-L.jpg`
        console.info(`[WebSearchService] Cover image found via OpenLibrary Covers: ${cleanCover}`)
        return cleanCover
      }
    }

    console.info(`[WebSearchService] No valid cover image URL found for ISBN ${cleanIsbn}.`)
    return null
  }

  /**
   * Search Serper.dev (Google Search) when SERPER_API_KEY is configured
   */
  private static async searchWithSerper(cleanIsbn: string): Promise<WebSearchBundle | null> {
    const apiKey = (process.env.SERPER_API_KEY || '').trim()
    if (!apiKey) return null

    const query = `ISBN ${cleanIsbn} book`
    const snippets: WebSearchSnippet[] = []
    const imageSet = new Set<string>()

    try {
      const webController = new AbortController()
      const webTimer = setTimeout(() => webController.abort(), 7000)

      const webRes = await fetch('https://google.serper.dev/search', {
        method: 'POST',
        headers: {
          'X-API-KEY': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ q: query, num: 8 }),
        signal: webController.signal,
      })

      clearTimeout(webTimer)

      if (webRes.ok) {
        const data = (await webRes.json()) as Record<string, any>

        if (data.knowledgeGraph) {
          const kg = data.knowledgeGraph
          const kgImg = normalizeHttpUrl(kg.imageUrl)
          if (kgImg) imageSet.add(kgImg)
          if (kg.title || kg.description) {
            const attrs = kg.attributes
              ? Object.entries(kg.attributes)
                  .map(([k, v]) => `${k}: ${v}`)
                  .join('; ')
              : ''
            snippets.push({
              title: String(kg.title || `ISBN ${cleanIsbn}`),
              link: normalizeHttpUrl(kg.website || kg.descriptionLink) || '',
              snippet: [kg.type, kg.description, attrs].filter(Boolean).join(' | '),
              imageUrl: kgImg || undefined,
            })
          }
        }

        if (Array.isArray(data.organic)) {
          for (const item of data.organic.slice(0, 8)) {
            const img = normalizeHttpUrl(item.imageUrl || item.thumbnailUrl)
            if (img) imageSet.add(img)
            const link = normalizeHttpUrl(item.link) || ''
            const title = typeof item.title === 'string' ? item.title.trim() : ''
            const snippet = typeof item.snippet === 'string' ? item.snippet.trim() : ''
            if (title || snippet) {
              snippets.push({ title, link, snippet, imageUrl: img || undefined })
            }
          }
        }
      } else {
        console.warn(`[WebSearchService] Serper search returned status ${webRes.status}`)
      }

      if (snippets.length > 0 || imageSet.size > 0) {
        return {
          query,
          provider: 'serper',
          snippets: snippets.slice(0, 8),
          candidateImages: Array.from(imageSet).slice(0, 6),
        }
      }
    } catch (err) {
      console.warn('[WebSearchService] Serper search failed, trying zero-key fallback...', err)
    }

    return null
  }

  /**
   * Zero-key fallback: Query DuckDuckGo HTML search endpoint and parse titles/snippets/links
   */
  private static async searchWithDuckDuckGo(cleanIsbn: string): Promise<WebSearchBundle | null> {
    const queries = [`"${cleanIsbn}"`, `ISBN ${cleanIsbn}`]
    let matchedQuery = queries[0]
    let snippets: WebSearchSnippet[] = []

    for (const query of queries) {
      const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`

      try {
        const controller = new AbortController()
        const timeoutId = setTimeout(() => controller.abort(), 7500)

        const res = await fetch(url, {
          method: 'GET',
          headers: {
            'User-Agent': BROWSER_USER_AGENT,
            Accept: 'text/html,application/xhtml+xml',
            'Accept-Language': 'en-US,en;q=0.9',
          },
          signal: controller.signal,
        })
        clearTimeout(timeoutId)

        if (!res.ok) {
          console.warn(`[WebSearchService] DuckDuckGo HTML returned status ${res.status}`)
          continue
        }

        const html = await res.text()
        const currentSnippets: WebSearchSnippet[] = []

        const linkRegex = /<a[^>]+class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
        const snippetRegex = /<(?:a|div)[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div)>/gi

        const links: Array<{ href: string; title: string }> = []
        let linkMatch: RegExpExecArray | null
        while ((linkMatch = linkRegex.exec(html)) !== null && links.length < 8) {
          const resolvedHref = unwrapDuckDuckGoLink(linkMatch[1]) || ''
          const title = decodeHtmlEntities(linkMatch[2])
          if (title) {
            links.push({ href: resolvedHref, title })
          }
        }

        const snippetTexts: string[] = []
        let snipMatch: RegExpExecArray | null
        while ((snipMatch = snippetRegex.exec(html)) !== null && snippetTexts.length < 8) {
          snippetTexts.push(decodeHtmlEntities(snipMatch[1]))
        }

        for (let i = 0; i < links.length; i++) {
          currentSnippets.push({
            title: links[i].title,
            link: links[i].href,
            snippet: snippetTexts[i] || '',
          })
        }

        if (currentSnippets.length > 0) {
          matchedQuery = query
          snippets = currentSnippets
          break
        }
      } catch (err) {
        console.warn('[WebSearchService] DuckDuckGo HTML search failed:', err)
      }
    }

    if (snippets.length === 0) {
      return null
    }

    return {
      query: matchedQuery,
      provider: 'duckduckgo',
      snippets,
      candidateImages: [],
    }
  }

  /**
   * Fetch live web search results for an ISBN
   */
  static async searchBookByIsbn(cleanIsbn: string): Promise<WebSearchBundle> {
    const serperResult = await this.searchWithSerper(cleanIsbn)
    if (serperResult && serperResult.snippets.length > 0) {
      return serperResult
    }

    const ddgResult = await this.searchWithDuckDuckGo(cleanIsbn)
    if (ddgResult && ddgResult.snippets.length > 0) {
      return ddgResult
    }

    return {
      query: `ISBN ${cleanIsbn} book`,
      provider: 'none',
      snippets: [],
      candidateImages: [],
    }
  }
}
