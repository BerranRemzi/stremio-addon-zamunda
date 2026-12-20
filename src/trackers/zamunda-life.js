const axios = require('axios');
const ZamundaLifeParser = require('../parsers/zamunda-life-parser');

/**
 * Result cache with TTL. Stremio re-requests the same movie repeatedly
 * (catalog refreshes, user navigation), and every extra request to the
 * public API risks Cloudflare flagging the addon's IP. A short TTL keeps
 * results fresh while absorbing the duplicate traffic.
 */
class ResultCache {
	constructor(ttlMs, maxEntries = 100) {
		this.ttlMs = ttlMs;
		this.maxEntries = maxEntries;
		this.entries = new Map();
	}

	get(key) {
		const entry = this.entries.get(key);
		if (!entry) return null;
		if (Date.now() - entry.t > this.ttlMs) {
			this.entries.delete(key);
			return null;
		}
		return entry.v;
	}

	set(key, value) {
		if (this.entries.size >= this.maxEntries) {
			// Evict the oldest entry (Map preserves insertion order)
			this.entries.delete(this.entries.keys().next().value);
		}
		this.entries.set(key, { v: value, t: Date.now() });
	}
}

/**
 * Zamunda.LIFE tracker (https://zamunda.life).
 *
 * Public JSON search API over an archive of magnet links collected from the
 * Zamunda.net archive, ArenaBG and Zelka. No authentication required.
 *
 * API quirks discovered by probing:
 * - Endpoint: GET /api/torrents?q={query}&offset={n}&limit={n}
 * - Matching is case-insensitive AND-style over title + description
 * - Punctuation in the query (`.`, `-`, `,`, `?`, `'`, ...) triggers HTTP 500
 *   or zero matches, so queries must be sanitized to letters/digits/spaces
 * - The API honors `limit` and serves up to 50 items per request, so a full
 *   search is usually ONE request instead of 5 pages of 20
 * - The site sits behind Cloudflare, which scores datacenter traffic
 *   (e.g. a Vercel deployment) as bot-like and answers 403 after the first
 *   few requests. Browser-like headers, single-request searches, a result
 *   cache and one retried attempt keep the addon under the radar.
 */
class ZamundaLifeAPI {
	constructor(config) {
		const envLimitRaw = process.env.ZAMUNDA_LIFE_LIMIT;
		const parsedEnvLimit = Number.parseInt(envLimitRaw, 10);
		const defaultLimit = Number.isFinite(parsedEnvLimit) ? parsedEnvLimit : 100;

		const configLimit = config && config.limit;
		const finalLimit = Number.isFinite(configLimit) ? configLimit : defaultLimit;

		this.config = {
			baseUrl: process.env.ZAMUNDA_LIFE_DOMAIN || 'https://zamunda.life',
			// Optional prefix-style relay: requests are sent to
			// {proxyUrl}/api/torrents?... instead of {baseUrl}/api/torrents?...
			// Needed when Cloudflare blocks the server's egress IP (e.g. a
			// Vercel deployment) - route through your own relay/proxy instead
			proxyUrl: process.env.ZAMUNDA_LIFE_PROXY_URL || null,
			// API hard-caps each response at 50 items (larger values are ignored)
			pageSize: 50,
			limit: finalLimit,
			// Filter results to Bulgarian audio torrents only, mirroring the
			// "с българско аудио" button on the site (bg_audio=true API param)
			bgAudioOnly: process.env.ZAMUNDA_LIFE_BG_AUDIO_ONLY === 'true',
			requestTimeoutMs: 15000,
			maxAttempts: 3,
			retryDelayMs: 750,
			cacheTtlMs: 15 * 60 * 1000, // 15 minutes
			// After a Cloudflare 403 (IP blocked as bot traffic), stop hitting
			// the API for this long instead of retrying into the block
			blockedCooldownMs: 10 * 60 * 1000 // 10 minutes
		};

		this.movieParser = new ZamundaLifeParser(this.config.baseUrl);
		this.initialized = false;
		this.searchCache = new ResultCache(this.config.cacheTtlMs);
		this.blockedUntil = 0;
	}

	/**
	 * Ensure the tracker is initialized. For Zamunda.LIFE this is a
	 * lightweight no-op that matches the shared tracker interface.
	 */
	async ensureInitialized() {
		if (this.initialized) {
			return;
		}

		// No authentication or remote setup required for the public API.
		this.initialized = true;
	}

	/**
	 * Sanitize a search query for the API.
	 * Punctuation and FTS special characters break the endpoint (HTTP 500),
	 * so only letters (incl. Cyrillic), digits and single spaces survive.
	 * @param {string} query - Raw search query
	 * @returns {string} Sanitized query
	 */
	sanitizeQuery(query) {
		if (!query) return '';
		return String(query)
			.replace(/[^\p{L}\p{N}]+/gu, ' ')
			.replace(/\s+/g, ' ')
			.trim();
	}

	/**
	 * Normalize a movie title for matching: strip punctuation and collapse
	 * whitespace (e.g. "Spider-Man: No Way Home" -> "spider man no way home")
	 * @param {string} title - Title to normalize
	 * @returns {string} Normalized title
	 */
	normalizeSearchTitle(title) {
		if (!title) return '';
		return this.sanitizeQuery(title).toLowerCase();
	}

	/**
	 * Sleep helper for retry backoff
	 * @param {number} ms - Milliseconds to wait
	 */
	sleep(ms) {
		return new Promise(resolve => setTimeout(resolve, ms));
	}

	/**
	 * Build browser-like request headers. The site's own frontend calls the
	 * API as a same-origin XHR, so mirroring those headers keeps the addon's
	 * traffic indistinguishable from the website's.
	 * @returns {Object} Header map
	 */
	buildRequestHeaders() {
		return {
			'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
			'Accept': 'application/json, text/plain, */*',
			'Accept-Language': 'en-US,en;q=0.9,bg;q=0.8',
			'Referer': `${this.config.baseUrl}/`,
			'Origin': this.config.baseUrl
		};
	}

	/**
	 * Build the API query parameters for one page request.
	 * @param {string} sanitizedQuery - Sanitized search query
	 * @param {number} offset - Page offset
	 * @returns {Object} Params for axios
	 */
	buildRequestParams(sanitizedQuery, offset) {
		const params = {
			q: sanitizedQuery,
			offset: offset,
			limit: this.config.pageSize
		};

		if (this.config.bgAudioOnly) {
			params.bg_audio = true;
		}

		return params;
	}

	/**
	 * The request root for API calls: the relay prefix when configured,
	 * otherwise the site itself.
	 * @returns {string} Base URL for /api/torrents requests
	 */
	getRequestBaseUrl() {
		const proxy = (this.config.proxyUrl || '').trim().replace(/\/+$/, '');
		return proxy || this.config.baseUrl;
	}

	/**
	 * Fetch one page from the API with retries on transient errors.
	 * Network errors and 429 (rate limiting) get a short backoff retry.
	 * A 403 means Cloudflare has blocked this server's IP as bot traffic -
	 * it trips the circuit breaker (no more requests this cooldown) and is
	 * NOT retried, because hammering the block only deepens it.
	 * @param {string} sanitizedQuery - Sanitized search query
	 * @param {number} offset - Page offset
	 * @returns {Promise<Array>} Raw API items for this page
	 */
	async fetchPage(sanitizedQuery, offset) {
		let lastError = null;

		for (let attempt = 1; attempt <= this.config.maxAttempts; attempt++) {
			try {
				const response = await axios.get(`${this.getRequestBaseUrl()}/api/torrents`, {
					params: this.buildRequestParams(sanitizedQuery, offset),
					timeout: this.config.requestTimeoutMs,
					headers: this.buildRequestHeaders()
				});

				return Array.isArray(response.data) ? response.data : [];
			} catch (error) {
				lastError = error;
				const status = error.response ? error.response.status : null;

				// 403 = Cloudflare IP block: stop immediately and cool down
				if (status === 403) {
					this.blockedUntil = Date.now() + this.config.blockedCooldownMs;
					console.warn(`🚫 [Zamunda.life] 403 from Cloudflare (IP blocked as bot traffic) - pausing requests for ${Math.round(this.config.blockedCooldownMs / 1000)}s. Set ZAMUNDA_LIFE_PROXY_URL to route through a relay.`);
					throw error;
				}

				// Only transient errors are retried: 429 rate limiting and
				// network-level failures (timeout, connection reset)
				const transient = status === null || status === 429;

				if (!transient || attempt === this.config.maxAttempts) {
					throw error;
				}

				const delay = this.config.retryDelayMs * attempt;
				console.warn(`⚠️ [Zamunda.life] ${status || 'network'} error on offset ${offset}, retrying in ${delay}ms (attempt ${attempt + 1}/${this.config.maxAttempts})`);
				await this.sleep(delay);
			}
		}

		throw lastError;
	}

	/**
	 * Search the public API and return normalized movie objects.
	 * Uses the `limit` parameter to fetch up to 50 items per request, so a
	 * full search is usually a single request (well below Cloudflare's bot
	 * radar). Results are cached briefly to absorb Stremio's repeat requests.
	 * @param {string} query - Raw search query
	 * @returns {Promise<Array>} Normalized movie objects
	 */
	async search(query) {
		await this.ensureInitialized();

		const sanitizedQuery = this.sanitizeQuery(query);
		if (!sanitizedQuery) {
			return [];
		}

		const cacheKey = (this.config.bgAudioOnly ? 'bgaudio:' : '') + sanitizedQuery.toLowerCase();
		const cached = this.searchCache.get(cacheKey);
		if (cached) {
			console.log(`📊 [Zamunda.life] Cache hit for "${sanitizedQuery}" (${cached.length} torrents)`);
			return cached;
		}

		// Circuit breaker: while Cloudflare has this server's IP blocked, do
		// not send more requests (they all fail and prolong the block).
		// Cached results above are still served during the cooldown.
		if (Date.now() < this.blockedUntil) {
			const remaining = Math.round((this.blockedUntil - Date.now()) / 1000);
			console.log(`🚫 [Zamunda.life] Blocked by Cloudflare, cooling down (${remaining}s left) - skipping "${sanitizedQuery}"`);
			return [];
		}

		const movies = [];
		const pageSize = this.config.pageSize;
		let offset = 0;

		try {
			while (offset < this.config.limit) {
				const items = await this.fetchPage(sanitizedQuery, offset);

				if (items.length === 0) {
					break;
				}

				for (const item of items) {
					const movie = this.movieParser.parseTorrent(item);
					if (movie) {
						movies.push(movie);
					}
				}

				// A short page means the archive is exhausted
				if (items.length < pageSize) {
					break;
				}

				offset += pageSize;
			}
		} catch (error) {
			// Return what we have; a partial result set is better than none
			if (movies.length > 0) {
				console.warn(`⚠️ [Zamunda.life] Error after fetching ${movies.length} torrents: ${error.message}`);
			} else {
				console.error(`❌ [Zamunda.life] Error searching API: ${error.message}`);
			}
			return movies;
		}

		this.searchCache.set(cacheKey, movies);
		console.log(`📊 [Zamunda.life] Parsed ${movies.length} torrents for query "${sanitizedQuery}"`);
		return movies;
	}

	/**
	 * Extract the release year for a movie record.
	 * The description usually carries the canonical title and year
	 * (e.g. "Blade Runner 2049 / Блейд Рънър 2049 (2017)") where the last
	 * 4-digit group is the real release year, so it is preferred over the
	 * torrent name itself (which may contain "2049" as part of the title).
	 * @param {Object} movie - Normalized movie object
	 * @returns {number|null} Release year or null
	 */
	extractYearFromMovie(movie) {
		// Prefer description: "(2017)" at the end is the canonical year
		if (movie.description) {
			const descYears = movie.description.match(/\((19|20)\d{2}\)/g);
			if (descYears && descYears.length > 0) {
				const year = parseInt(descYears[descYears.length - 1].replace(/[()]/g, ''), 10);
				if (!isNaN(year)) return year;
			}

			// Bracketed year variants: "Аритмия [2017]"
			const bracketYear = movie.description.match(/\[(19|20)\d{2}\]/);
			if (bracketYear) {
				return parseInt(bracketYear[0].replace(/[\[\]]/g, ''), 10);
			}

			// Fallback: last 4-digit year anywhere in description
			const anyYears = movie.description.match(/\b(19|20)\d{2}\b/g);
			if (anyYears && anyYears.length > 0) {
				const year = parseInt(anyYears[anyYears.length - 1], 10);
				if (!isNaN(year)) return year;
			}
		}

		// Fall back to the torrent title
		return this.extractYearFromTitle(movie.title);
	}

	/**
	 * Extract year from a torrent title
	 * @param {string} title - Torrent title
	 * @returns {number|null} Extracted year or null
	 */
	extractYearFromTitle(title) {
		if (!title) return null;

		const yearMatch = title.match(/\b(19|20)\d{2}\b/);
		return yearMatch ? parseInt(yearMatch[0], 10) : null;
	}

	/**
	 * Filter movie results based on title containment and year matching.
	 * The torrent name often uses dots/hyphens instead of spaces, so both
	 * title and description are normalized before comparison.
	 * @param {Array} movies - Normalized movie objects
	 * @param {string} searchTitle - Original search title
	 * @param {number|string|null} searchYear - Optional year to match
	 * @returns {Array} Filtered movie objects
	 */
	filterMoviesByTitleAndYear(movies, searchTitle, searchYear = null) {
		if (!movies || movies.length === 0) return [];

		const normalizedSearchTitle = this.normalizeSearchTitle(searchTitle);
		if (!normalizedSearchTitle) return [];

		const searchYearNum = searchYear ? parseInt(searchYear, 10) : null;

		return movies.filter(movie => {
			const normalizedTorrentTitle = this.normalizeSearchTitle(movie.title);
			const normalizedDescription = movie.description ? this.normalizeSearchTitle(movie.description) : '';

			// Title must appear in the torrent name or the description
			// (the description carries the canonical transliterated title)
			const titleMatch =
				normalizedTorrentTitle.includes(normalizedSearchTitle) ||
				normalizedDescription.includes(normalizedSearchTitle);

			if (!titleMatch) return false;

			// Year match (with ±1 tolerance like other trackers) when provided
			if (searchYearNum && !isNaN(searchYearNum)) {
				const movieYear = this.extractYearFromMovie(movie);
				return movieYear !== null && Math.abs(movieYear - searchYearNum) <= 1;
			}

			return true;
		});
	}

	/**
	 * Search for movies by title and optionally by year
	 * @param {string} title - Movie title to search for
	 * @param {number|string} year - Optional year to filter results (e.g., 2012 or "2012")
	 * @returns {Promise<Array>} Array of torrent objects matching the search criteria
	 */
	async searchByTitle(title, year = null) {
		try {
			if (!title || typeof title !== 'string') {
				console.warn('Invalid title provided to searchByTitle');
				return [];
			}

			const searchDisplay = year ? `${title} (${year})` : title;
			console.log(`🔍 [Zamunda.life] Searching for: ${searchDisplay}`);

			const results = await this.search(title);

			if (results.length === 0) {
				console.log(`❌ [Zamunda.life] No movies found for: ${searchDisplay}`);
				return [];
			}

			const filteredResults = this.filterMoviesByTitleAndYear(results, title, year);

			if (filteredResults.length === 0) {
				console.log(`❌ [Zamunda.life] No matching movies found for: ${searchDisplay}`);
				return [];
			}

			console.log(`✅ [Zamunda.life] Found ${filteredResults.length} matching movies for: ${searchDisplay}`);

			return this.movieParser.convertMoviesToTorrents(filteredResults);
		} catch (error) {
			console.error('❌ [Zamunda.life] Error searching by title:', error.message);
			return [];
		}
	}

	/**
	 * Format torrents as Stremio streams. Magnet links already carry the
	 * infoHash, so formatting is purely local metadata work.
	 * @param {Array} torrents - Torrent objects from searchByTitle
	 * @returns {Promise<Array>} Stremio stream objects
	 */
	async formatTorrentsAsStreams(torrents) {
		return this.movieParser.formatTorrentsAsStreams(torrents);
	}
}

module.exports = ZamundaLifeAPI;
