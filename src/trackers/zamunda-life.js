const axios = require('axios');
const ZamundaLifeParser = require('../parsers/zamunda-life-parser');

/**
 * Zamunda.LIFE tracker (https://zamunda.life).
 *
 * Public JSON search API over an archive of magnet links collected from the
 * Zamunda.net archive, ArenaBG and Zelka. No authentication required.
 *
 * API quirks discovered by probing:
 * - Endpoint: GET /api/torrents?q={query}&offset={n} (20 items per page)
 * - Matching is case-insensitive AND-style over title + description
 * - Punctuation in the query (`.`, `-`, `,`, `?`, `'`, ...) triggers HTTP 500
 *   or zero matches, so queries must be sanitized to letters/digits/spaces
 * - offset is capped by the site itself (no results beyond the archive end)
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
			limit: finalLimit,
			pageSize: 20
		};

		this.movieParser = new ZamundaLifeParser(this.config.baseUrl);
		this.initialized = false;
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
	 * Search the public API and return normalized movie objects.
	 * Paginates up to `limit` results (site returns 20 items per page).
	 * @param {string} query - Raw search query
	 * @returns {Promise<Array>} Normalized movie objects
	 */
	async search(query) {
		await this.ensureInitialized();

		const sanitizedQuery = this.sanitizeQuery(query);
		if (!sanitizedQuery) {
			return [];
		}

		const movies = [];
		const pageSize = this.config.pageSize;
		let offset = 0;

		try {
			while (offset < this.config.limit) {
				const response = await axios.get(`${this.config.baseUrl}/api/torrents`, {
					params: {
						q: sanitizedQuery,
						offset: offset
					},
					timeout: 15000,
					headers: {
						'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
					}
				});

				const items = Array.isArray(response.data) ? response.data : [];
				if (items.length === 0) {
					break;
				}

				for (const item of items) {
					const movie = this.movieParser.parseTorrent(item);
					if (movie) {
						movies.push(movie);
					}
				}

				if (items.length < pageSize) {
					break;
				}

				offset += pageSize;
			}
		} catch (error) {
			console.error('❌ [Zamunda.life] Error searching API:', error.message);
			return [];
		}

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
