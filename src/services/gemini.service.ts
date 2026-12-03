import { GoogleGenAI } from '@google/genai'
import { MetadataNormalizer } from './metadata.normalizer'
import { WebSearchBundle, isValidImageUrl, normalizeHttpUrl } from './webSearch.service'

export interface GeminiClassificationResult {
  category: string
  subjects: string[]
  confidence: 'high' | 'medium' | 'low'
  explanation: string
  usedGemini: boolean
  rawResponse?: string
}

export interface GeminiIsbnLookupResult {
  found: boolean
  isbn: string
  title: string
  authors: string[]
  publisher: string
  publishedDate: string
  description: string
  pageCount: number | null
  categories: string[]
  language: string
  coverImageUrl: string | null
}

export class GeminiRateLimitError extends Error {
  statusCode = 429
  constructor(
    message = 'Gemini API rate limit reached (429 RESOURCE_EXHAUSTED). Please wait a moment and try again or enter book details manually.'
  ) {
    super(message)
    this.name = 'GeminiRateLimitError'
  }
}

/**
 * Detect 429 RESOURCE_EXHAUSTED rate-limit / quota errors from Gemini API
 */
function isRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    const str = String(err || '')
    return str.includes('429') || str.includes('RESOURCE_EXHAUSTED')
  }
  const anyErr = err as { status?: number; code?: number; message?: string }
  if (anyErr.status === 429 || anyErr.code === 429) return true
  const msg = anyErr.message || String(err)
  return msg.includes('"code":429') || msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED')
}

/**
 * Extract the first valid JSON object from a Gemini response (handles optional markdown code fences)
 */
function extractJsonObject(rawText: string): Record<string, unknown> | null {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()

  try {
    const parsed = JSON.parse(cleaned)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    const firstBrace = cleaned.indexOf('{')
    const lastBrace = cleaned.lastIndexOf('}')
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        const sliced = cleaned.slice(firstBrace, lastBrace + 1)
        const parsed = JSON.parse(sliced)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      } catch {
        return null
      }
    }
  }

  return null
}

export class GeminiService {
  private static aiClient: GoogleGenAI | null = null

  /**
   * Lazily initialize GoogleGenAI client with GEMINI_API_KEY from environment
   */
  private static getClient(): GoogleGenAI | null {
    if (!this.aiClient) {
      const apiKey = process.env.GEMINI_API_KEY
      if (!apiKey) {
        console.warn('⚠️ [GeminiService] GEMINI_API_KEY not configured in environment')
        return null
      }
      this.aiClient = new GoogleGenAI({ apiKey })
    }
    return this.aiClient
  }

  /**
   * Ordered list of Gemini models for free-tier ungrounded generation
   */
  private static getModelsToTry(): string[] {
    const primaryModel = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'
    return Array.from(new Set([primaryModel, 'gemini-3.1-flash-lite', 'gemini-3.8-flash']))
  }

  /**
   * Classify book metadata using Google Gemini API as intelligent fallback
   */
  static async classifyBook(book: {
    name?: string
    bookName?: string
    authorName?: string
    publisher?: string
    publication?: string
    description?: string
    category?: string
    language?: string
    isbn?: string
  }): Promise<GeminiClassificationResult> {
    const title = book.name || book.bookName || 'Unknown Title'
    const author = book.authorName || 'Unknown Author'
    const description = book.description || ''
    const approvedCategories = MetadataNormalizer.getAllApprovedCategories()

    const fallbackResult: GeminiClassificationResult = {
      category: MetadataNormalizer.normalizeGenre(book.category || 'General Literature'),
      subjects: MetadataNormalizer.normalizeSubjects(description.slice(0, 50)),
      confidence: 'low',
      explanation: 'Default rule-based classification (Gemini fallback unavailable)',
      usedGemini: false,
    }

    const client = this.getClient()
    if (!client) {
      return fallbackResult
    }

    const prompt = `You are an expert librarian and library categorization assistant.
Analyze the following book and classify its primary category and subject keywords.

Book Details:
- Title: "${title}"
- Author(s): "${author}"
- Publisher: "${book.publisher || book.publication || 'Unknown'}"
- Current Category Hint: "${book.category || 'Unknown'}"
- Description/Summary: "${description.slice(0, 1000)}"

Instructions:
1. Select the single most fitting category from this strict approved list:
${approvedCategories.map((c) => `- "${c}"`).join('\n')}

2. Provide 3 to 6 normalized subject tags (lowercase, descriptive topic tags like "machine-learning", "world-war-2", "investing").
3. Determine your confidence ("high", "medium", or "low").
4. Provide a concise 1-2 sentence explanation of why this category and subjects fit this book.

Respond ONLY with a valid JSON object matching this schema:
{
  "category": "string from the approved list",
  "subjects": ["string"],
  "confidence": "high" | "medium" | "low",
  "explanation": "string"
}`

    const uniqueModels = this.getModelsToTry()

    for (const model of uniqueModels) {
      try {
        const response = await client.models.generateContent({
          model,
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            temperature: 0.1,
          },
        })

        const text = response.text?.trim()
        if (!text) continue

        const parsed = JSON.parse(text)
        const normalizedCategory = MetadataNormalizer.normalizeGenre(parsed.category)
        const normalizedSubjects = MetadataNormalizer.normalizeSubjects(parsed.subjects || [])

        return {
          category: normalizedCategory,
          subjects: normalizedSubjects,
          confidence: (['high', 'medium', 'low'].includes(parsed.confidence)
            ? parsed.confidence
            : 'medium') as 'high' | 'medium' | 'low',
          explanation: parsed.explanation || `Classified as ${normalizedCategory} based on title and subject analysis.`,
          usedGemini: true,
          rawResponse: text,
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        console.warn(`[GeminiService] Model ${model} request failed:`, msg)
        // Stop retrying across models immediately on 429 since quotas are project-wide
        if (isRateLimitError(err)) {
          console.warn('[GeminiService] 429 RESOURCE_EXHAUSTED encountered; aborting model retries.')
          break
        }
      }
    }

    return fallbackResult
  }

  /**
   * Extract structured Book metadata from external web search snippets using ungrounded Gemini JSON generation.
   * Works 100% on the Gemini API Free Tier without googleSearch grounding.
   */
  static async extractBookFromSearchResults(
    cleanIsbn: string,
    searchBundle: WebSearchBundle
  ): Promise<GeminiIsbnLookupResult | null> {
    if (!searchBundle.snippets || searchBundle.snippets.length === 0) {
      return null
    }

    const client = this.getClient()
    if (!client) {
      return null
    }

    const approvedCategories = MetadataNormalizer.getAllApprovedCategories()

    const formattedSnippets = searchBundle.snippets
      .map(
        (s, idx) =>
          `[${idx + 1}] Title: ${s.title}\n    Link: ${s.link || 'N/A'}\n    Snippet: ${s.snippet}${
            s.imageUrl ? `\n    Image: ${s.imageUrl}` : ''
          }`
      )
      .join('\n\n')

    const formattedImages =
      searchBundle.candidateImages.length > 0
        ? searchBundle.candidateImages.map((img, i) => `  - Candidate ${i + 1}: ${img}`).join('\n')
        : '  (None found)'

    const prompt = `You are a strict bibliographic data extractor for a library catalog.
Your job is to extract structured book metadata for ISBN "${cleanIsbn}" using ONLY the retrieved web search results below.

RETRIEVED WEB SEARCH RESULTS (Provider: ${searchBundle.provider}):
${formattedSnippets}

CANDIDATE COVER IMAGE URLS FROM SEARCH:
${formattedImages}

STRICT EXTRACTION RULES:
1. Extract ONLY facts explicitly supported by the provided search results above. Do NOT guess, invent, or hallucinate any fields.
2. Verify that the search results actually describe the book with ISBN "${cleanIsbn}" (or its matching ISBN-10/ISBN-13 equivalent). If the search results are unrelated, ambiguous, or do not identify a real book title and author, return ONLY:
   {"found": false}
3. Respond ONLY with a valid JSON object matching this exact schema:
{
  "found": true,
  "isbn": "${cleanIsbn}",
  "title": "Exact book title from snippets",
  "authors": ["Author Name 1"],
  "publisher": "Publisher name from snippets or 'Unknown Publisher'",
  "publishedDate": "YYYY or date string from snippets, or ''",
  "description": "Concise 1-3 sentence synopsis supported by the snippets, or ''",
  "pageCount": 240,
  "categories": ["Best fitting category from approved list below"],
  "language": "Language (e.g., Malayalam, English, Hindi, Tamil)",
  "coverImageUrl": "Best direct image URL from the candidate list above, or null if none is a valid book cover image"
}

Approved Categories (choose 1-2 best fits for "categories"):
${approvedCategories.map((c) => `- "${c}"`).join('\n')}

Additional Field Rules:
- "pageCount" MUST be a positive integer if explicitly stated in the snippets, otherwise null.
- "authors" MUST be a non-empty array of author names found in the snippets.
- "coverImageUrl" MUST be chosen strictly from the candidate URLs or snippet images above (or null if none exist). Never invent a URL.`

    const uniqueModels = this.getModelsToTry()

    for (const model of uniqueModels) {
      try {
        const response = await client.models.generateContent({
          model,
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            temperature: 0.1,
          },
        })

        const text = response.text?.trim()
        if (!text) continue

        const parsed = extractJsonObject(text)
        if (!parsed) {
          console.warn(`[GeminiService] Could not parse JSON from ${model} extraction response.`)
          continue
        }

        if (parsed.found !== true) {
          console.info(`[GeminiService] Search snippets did not confirm ISBN ${cleanIsbn} (${model}).`)
          return null
        }

        const rawTitle = typeof parsed.title === 'string' ? parsed.title.trim() : ''
        const rawAuthors = Array.isArray(parsed.authors)
          ? parsed.authors
              .filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
              .map((a) => a.trim())
          : typeof parsed.authors === 'string' && parsed.authors.trim()
          ? parsed.authors
              .split(',')
              .map((a) => a.trim())
              .filter(Boolean)
          : []

        if (!rawTitle || rawAuthors.length === 0) {
          console.warn(`[GeminiService] Incomplete extracted metadata for ISBN ${cleanIsbn} from ${model}.`)
          return null
        }

        const rawPublisher =
          typeof parsed.publisher === 'string' && parsed.publisher.trim()
            ? parsed.publisher.trim()
            : 'Unknown Publisher'
        const rawPublishedDate =
          typeof parsed.publishedDate === 'string' ? parsed.publishedDate.trim() : ''
        const rawDescription =
          typeof parsed.description === 'string' ? parsed.description.trim() : ''

        const rawPageCount =
          typeof parsed.pageCount === 'number' && Number.isFinite(parsed.pageCount) && parsed.pageCount >= 1
            ? Math.round(parsed.pageCount)
            : typeof parsed.pageCount === 'string' && /^\d+$/.test(parsed.pageCount.trim())
            ? Math.max(1, parseInt(parsed.pageCount.trim(), 10))
            : null

        const rawCategories = Array.isArray(parsed.categories)
          ? parsed.categories.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
          : typeof parsed.categories === 'string' && parsed.categories.trim()
          ? [parsed.categories.trim()]
          : []

        const normalizedCategories =
          rawCategories.length > 0
            ? rawCategories.map((c) => MetadataNormalizer.normalizeGenre(c))
            : ['General Literature']

        const normalizedLanguage = MetadataNormalizer.normalizeLanguage(
          typeof parsed.language === 'string' ? parsed.language : 'English'
        )

        const candidateCover = normalizeHttpUrl(parsed.coverImageUrl)
        const validatedCover =
          candidateCover && (await isValidImageUrl(candidateCover)) ? candidateCover : null

        return {
          found: true,
          isbn: cleanIsbn,
          title: rawTitle,
          authors: rawAuthors,
          publisher: rawPublisher,
          publishedDate: rawPublishedDate,
          description: rawDescription,
          pageCount: rawPageCount,
          categories: normalizedCategories,
          language: normalizedLanguage,
          coverImageUrl: validatedCover,
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        console.warn(`[GeminiService] Extraction on model ${model} failed:`, msg)
        // Stop retrying across models immediately on 429 since quotas are shared project-wide
        if (isRateLimitError(err)) {
          throw new GeminiRateLimitError()
        }
      }
    }

    return null
  }
}
