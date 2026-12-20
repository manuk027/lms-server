import { GeminiRateLimitError, GeminiService } from './gemini.service'
import { MetadataNormalizer } from './metadata.normalizer'
import { WebSearchService } from './webSearch.service'

export interface FetchedBookMetadata {
  isbn: string
  name: string
  authorName: string
  publication: string
  noOfPages: number | ''
  language: string
  category: string
  subjects: string[]
  coverImageUrl?: string
  referenceUrl?: string
  publishYear?: string
  description?: string
  source: 'googlebooks' | 'openlibrary' | 'gemini' | 'manual'
  metadataSource: 'google-books' | 'openlibrary' | 'gemini' | 'manual'
}

export class IsbnService {
  /**
   * Fetch rich book metadata from Google Books, OpenLibrary, and
   * Free Web Search + Ungrounded Gemini extraction fallback by ISBN.
   */
  static async lookupIsbn(rawIsbn: string): Promise<FetchedBookMetadata> {
    const cleanIsbn = rawIsbn.replace(/[^0-9X]/gi, '').trim()
    if (!cleanIsbn || (cleanIsbn.length !== 10 && cleanIsbn.length !== 13)) {
      throw new Error('Please provide a valid 10-digit or 13-digit ISBN code.')
    }

    // 1. Try Google Books API first for rich description & categories
    try {
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), 7000)
      const gbRes = await fetch(
        `https://www.googleapis.com/books/v1/volumes?q=isbn:${cleanIsbn}`,
        { signal: controller.signal }
      )
      clearTimeout(timeoutId)

      if (gbRes.ok) {
        const gbData = await gbRes.json()
        if (gbData.items && gbData.items.length > 0) {
          const vol = gbData.items[0].volumeInfo || {}
          const title = typeof vol.title === 'string' ? vol.title.trim() : ''
          const authorsList = Array.isArray(vol.authors)
            ? vol.authors.filter((a: unknown): a is string => typeof a === 'string' && a.trim().length > 0)
            : []

          if (title && authorsList.length > 0) {
            const rawCategories = Array.isArray(vol.categories) ? vol.categories : []
            const rawCategory = rawCategories[0] || 'General'
            const normalizedCategory = MetadataNormalizer.normalizeGenre(rawCategory)
            const normalizedSubjects = MetadataNormalizer.normalizeSubjects(rawCategories)

            const cover =
              vol.imageLinks?.thumbnail ||
              vol.imageLinks?.smallThumbnail ||
              `https://covers.openlibrary.org/b/isbn/${cleanIsbn}-L.jpg`
            const secureCover = cover.replace(/^http:\/\//i, 'https://')

            return {
              isbn: cleanIsbn,
              name: title,
              authorName: authorsList.join(', '),
              publication: vol.publisher || 'Unknown Publisher',
              noOfPages: typeof vol.pageCount === 'number' && vol.pageCount >= 1 ? vol.pageCount : '',
              language: MetadataNormalizer.normalizeLanguage(vol.language || 'English'),
              category: normalizedCategory,
              subjects: normalizedSubjects,
              coverImageUrl: secureCover,
              publishYear: vol.publishedDate ? String(vol.publishedDate).substring(0, 4) : '',
              description: typeof vol.description === 'string' ? vol.description : '',
              source: 'googlebooks',
              metadataSource: 'google-books',
            }
          }
          console.info(`[IsbnService] Google Books returned incomplete data for ISBN ${cleanIsbn}, trying OpenLibrary...`)
        }
      }
    } catch (err) {
      console.warn('[IsbnService] Google Books lookup failed, attempting OpenLibrary...', err)
    }

    // 2. Fallback to Open Library
    try {
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), 7000)
      const olRes = await fetch(
        `https://openlibrary.org/api/books?bibkeys=ISBN:${cleanIsbn}&format=json&jscmd=data`,
        {
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        }
      )
      clearTimeout(timeoutId)

      if (olRes.ok) {
        const olData = await olRes.json()
        const bookData = olData[`ISBN:${cleanIsbn}`]
        const title = typeof bookData?.title === 'string' ? bookData.title.trim() : ''
        const authorsList = Array.isArray(bookData?.authors)
          ? bookData.authors
              .map((a: { name?: string }) => (typeof a?.name === 'string' ? a.name.trim() : ''))
              .filter(Boolean)
          : []

        if (title && authorsList.length > 0) {
          const publication =
            Array.isArray(bookData.publishers) && bookData.publishers.length > 0 && bookData.publishers[0]?.name
              ? String(bookData.publishers[0].name).trim()
              : 'Unknown Publisher'

          const rawSubjects = Array.isArray(bookData.subjects)
            ? bookData.subjects
                .map((s: { name?: string }) => (typeof s?.name === 'string' ? s.name : ''))
                .filter(Boolean)
            : []
          const rawCategory = rawSubjects[0] || 'General Literature'

          const cover =
            bookData.cover?.large ||
            bookData.cover?.medium ||
            bookData.cover?.small ||
            `https://covers.openlibrary.org/b/isbn/${cleanIsbn}-L.jpg`

          return {
            isbn: cleanIsbn,
            name: title,
            authorName: authorsList.join(', '),
            publication,
            noOfPages: typeof bookData.number_of_pages === 'number' && bookData.number_of_pages >= 1 ? bookData.number_of_pages : '',
            language: 'English',
            category: MetadataNormalizer.normalizeGenre(rawCategory),
            subjects: MetadataNormalizer.normalizeSubjects(rawSubjects),
            coverImageUrl: cover,
            publishYear: bookData.publish_date ? String(bookData.publish_date) : '',
            description: typeof bookData.notes === 'string' ? bookData.notes : '',
            source: 'openlibrary',
            metadataSource: 'openlibrary',
          }
        }
        if (bookData) {
          console.info(`[IsbnService] OpenLibrary returned incomplete data for ISBN ${cleanIsbn}, trying Web Search + Gemini fallback...`)
        }
      }
    } catch (err) {
      console.warn('[IsbnService] Open Library lookup failed, attempting Web Search + Gemini fallback...', err)
    }

    // 3. Free-Tier Fallback: External Web Search (Serper.dev / DuckDuckGo) -> Ungrounded Gemini JSON Extraction
    console.info(
      `[IsbnService] Google Books & OpenLibrary yielded no complete match for ISBN ${cleanIsbn}. Running Web Search + Gemini extraction...`
    )

    const searchBundle = await WebSearchService.searchBookByIsbn(cleanIsbn)
    if (!searchBundle.snippets || searchBundle.snippets.length === 0) {
      throw new Error(
        `No web search results or catalog metadata found for ISBN ${rawIsbn}. Please enter details manually.`
      )
    }

    const geminiResult = await GeminiService.extractBookFromSearchResults(cleanIsbn, searchBundle)
    if (geminiResult && geminiResult.found && geminiResult.title && geminiResult.authors.length > 0) {
      const primaryCategory = MetadataNormalizer.normalizeGenre(geminiResult.categories[0] || 'General Literature')
      const normalizedSubjects = MetadataNormalizer.normalizeSubjects(geminiResult.categories)
      const organicLinks = searchBundle.snippets.map((s) => s.link).filter(Boolean)
      const topLink = organicLinks[0]

      let resolvedCoverUrl: string | null = geminiResult.coverImageUrl
      if (!resolvedCoverUrl || !(await WebSearchService.isValidImageUrl(resolvedCoverUrl))) {
        resolvedCoverUrl = await WebSearchService.fetchBookCoverUrl(
          cleanIsbn,
          geminiResult.title,
          geminiResult.authors,
          organicLinks
        )
      }

      return {
        isbn: geminiResult.isbn,
        name: geminiResult.title,
        authorName: geminiResult.authors.join(', '),
        publication: geminiResult.publisher || 'Unknown Publisher',
        noOfPages: geminiResult.pageCount !== null && geminiResult.pageCount >= 1 ? geminiResult.pageCount : '',
        language: MetadataNormalizer.normalizeLanguage(geminiResult.language || 'English'),
        category: primaryCategory,
        subjects: normalizedSubjects,
        coverImageUrl: resolvedCoverUrl || '',
        referenceUrl: topLink || undefined,
        publishYear: geminiResult.publishedDate ? geminiResult.publishedDate.substring(0, 4) : '',
        description: geminiResult.description || '',
        source: 'gemini',
        metadataSource: 'gemini',
      }
    }

    throw new Error(
      `No verified catalog metadata found for ISBN ${rawIsbn} across Google Books, OpenLibrary, or Web Search. Please enter details manually.`
    )
  }
}

export { GeminiRateLimitError }
