const { extractResolution } = require('../utils/resolutionExtractor');

/**
 * Parser for the Zamunda.LIFE public search API (https://zamunda.life).
 *
 * The site aggregates magnet links from the Zamunda.net archive, ArenaBG and
 * Zelka. It is NOT a tracker itself and stores no content - it only indexes
 * torrent metadata (titles, sizes) and magnet links. No authentication is
 * required for the API.
 */
class ZamundaLifeParser {
	constructor(baseUrl = 'https://zamunda.life') {
		this.baseUrl = baseUrl;
	}

	/**
	 * Validate and normalize a raw torrent record from the API.
	 * Records without a usable magnet link (no 40-char hex infoHash) are dropped.
	 * @param {Object} item - Raw API record
	 * @returns {Object|null} Normalized movie object or null if unusable
	 */
	parseTorrent(item) {
		if (!item || typeof item !== 'object') return null;

		const title = String(item.title || '').trim();
		const magnetLink = String(item.link || '').trim();

		if (!title || !magnetLink.startsWith('magnet:')) return null;

		// Only v1 hex infoHashes are usable by Stremio (the site marks the
		// rest as "Загубен"/lost). Base32 magnets are not part of the archive.
		const infoHashMatch = magnetLink.match(/urn:btih:([a-fA-F0-9]{40})/);
		if (!infoHashMatch) return null;

		return {
			id: String(item.external_id != null ? item.external_id : infoHashMatch[1]),
			title: title,
			description: item.description ? String(item.description).trim() : null,
			category: item.category ? String(item.category).trim() : null,
			size: item.size ? String(item.size).trim() : null,
			hasBulgarianAudio: item.is_bgaudio === 1 || item.is_bgaudio === '1' || item.is_bgaudio === true,
			source: item.source ? String(item.source).trim() : null,
			magnetLink: magnetLink,
			infoHash: infoHashMatch[1].toLowerCase()
		};
	}

	/**
	 * Convert normalized API records to the shared torrent object format
	 * used by the addon stream handler.
	 * @param {Array} movies - Normalized movie objects
	 * @returns {Array} Torrent objects
	 */
	convertMoviesToTorrents(movies) {
		return movies
			.map(movie => ({
				title: movie.title,
				url: movie.magnetLink,
				infoHash: movie.infoHash,
				size: movie.size,
				hasBulgarianAudio: movie.hasBulgarianAudio,
				category: movie.category,
				description: movie.description
			}))
			.filter(torrent => torrent.title && torrent.url);
	}

	/**
	 * Format torrents as Stremio stream objects.
	 * Magnet links already carry the infoHash, so no torrent file download
	 * is needed - streams are produced purely from metadata.
	 * @param {Array} torrents - Torrent objects from convertMoviesToTorrents
	 * @returns {Array} Stremio stream objects
	 */
	formatTorrentsAsStreams(torrents) {
		return torrents.map(torrent => {
			const resolution = extractResolution(torrent.title);
			const bgFlag = torrent.hasBulgarianAudio ? ' 🇧🇬' : '';
			const size = torrent.size ? ` 💾 ${torrent.size}` : '';

			return {
				name: `zamunda.life\n${resolution}`,
				title: `${torrent.title}${bgFlag}${size}`,
				infoHash: torrent.infoHash,
				type: 'movie'
			};
		}).filter(stream => stream.infoHash);
	}
}

module.exports = ZamundaLifeParser;
