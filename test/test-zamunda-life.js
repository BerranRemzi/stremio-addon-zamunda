require('dotenv').config();
const ZamundaLifeAPI = require('../src/trackers/zamunda-life');

async function testZamundaLife() {
	console.log('🧪 Testing Zamunda.LIFE API...\n');

	const api = new ZamundaLifeAPI({});
	let failures = 0;

	// --- Unit checks: query sanitization ---
	// Case is preserved (the API matches case-insensitively); only punctuation
	// is stripped because it breaks the API with HTTP 500.
	const sanitizeCases = [
		['Spider-Man: No Way Home', 'Spider Man No Way Home'],
		["Lenna's Inception", 'Lenna s Inception'],
		['The.lord.of.the.rings', 'The lord of the rings'],
		['O Brother, Where Art Thou?', 'O Brother Where Art Thou']
	];
	console.log('🔍 Testing query sanitization (punctuation breaks the API):');
	for (const [input, expected] of sanitizeCases) {
		const actual = api.sanitizeQuery(input);
		const ok = actual === expected;
		console.log(`  ${ok ? '✓' : '✗'} "${input}" -> "${actual}"`);
		if (!ok) failures++;
	}
	console.log('');

	// --- Unit checks: year extraction (description preferred over title) ---
	console.log('🔍 Testing year extraction (description carries the canonical year):');
	const yearCases = [
		[{ title: 'Blade.Runner.2049.1080p.WEBRip.H264.BGAUDIO-L7', description: 'Blade Runner 2049 / Блейд Рънър 2049 (2017)' }, 2017],
		[{ title: 'Inception.2010.1080p.BrRip.x264.AVC.Dual Audio-ASA', description: 'Inception / Генезис (2010)' }, 2010],
		[{ title: 'Aritmiya_2017_WEB-DLRip_iT_by_Dalemake.avi', description: 'Аритмия [2017]' }, 2017],
		[{ title: 'The.Karate.Kid.1984.REMASTERED.720p', description: null }, 1984]
	];
	for (const [movie, expected] of yearCases) {
		const actual = api.extractYearFromMovie(movie);
		const ok = actual === expected;
		console.log(`  ${ok ? '✓' : '✗'} "${movie.title.slice(0, 40)}..." -> ${actual}`);
		if (!ok) failures++;
	}
	console.log('');

	try {
		await api.ensureInitialized();
		console.log('✓ API Initialized');

		// Test search
		console.log('\n🔍 Testing searchByTitle("The Matrix", 1999)...');
		const results = await api.searchByTitle('The Matrix', 1999);
		console.log(`Found ${results.length} results`);

		if (results.length > 0) {
			const first = results[0];
			const hasMagnet = first.url && first.url.startsWith('magnet:');
			const hasHash = /^[a-f0-9]{40}$/.test(first.infoHash || '');
			console.log('📊 First 3 results:');
			results.slice(0, 3).forEach((torrent, index) => {
				console.log(`  ${index + 1}. ${torrent.title}`);
				console.log(`     URL: ${torrent.url.substring(0, 80)}...`);
				console.log(`     Size: ${torrent.size || 'N/A'} | BG Audio: ${torrent.hasBulgarianAudio ? '✓' : '✗'}`);
			});

			if (!hasMagnet || !hasHash) {
				console.log('❌ First result missing magnet link or infoHash');
				failures++;
			}

			// Test stream formatting
			console.log('\n🎬 Testing formatTorrentsAsStreams...');
			const streams = await api.formatTorrentsAsStreams(results);
			console.log(`Formatted ${streams.length} streams`);
			if (streams.length > 0) {
				console.log('  Sample stream:', JSON.stringify(streams[0]));
				if (streams.some(s => !s.infoHash)) {
					console.log('❌ Some streams missing infoHash');
					failures++;
				}
			} else {
				console.log('❌ No streams formatted');
				failures++;
			}

			// Test a hyphenated title end-to-end (must not hit the 500-prone path)
			console.log('\n🔍 Testing searchByTitle("Spider-Man: No Way Home", 2021)...');
			const spider = await api.searchByTitle('Spider-Man: No Way Home', 2021);
			console.log(`Found ${spider.length} results`);
			if (spider.length === 0) {
				console.log('❌ Expected results for Spider-Man: No Way Home');
				failures++;
			}

			// Test year filtering excludes wrong-year releases
			console.log('\n🔍 Testing year filtering with "It" (2017)...');
			const it2017 = await api.searchByTitle('It', 2017);
			const wrongYear = it2017.filter(t => {
				const y = api.extractYearFromTitle(t.title);
				return y !== null && Math.abs(y - 2017) > 1;
			});
			console.log(`Found ${it2017.length} results`);
			if (it2017.length > 0 && wrongYear.length === it2017.length) {
				console.log('❌ Year filtering appears to not work');
				failures++;
			}
		} else {
			console.log('❌ No results found for The Matrix - search failed');
			failures++;
		}

		console.log('');
		if (failures === 0) {
			console.log('✅ All Zamunda.LIFE tests completed successfully!');
		} else {
			console.log(`❌ ${failures} Zamunda.LIFE test check(s) failed`);
			process.exitCode = 1;
		}
	} catch (error) {
		console.error('❌ Test failed:', error.message);
		process.exitCode = 1;
	}
}

testZamundaLife();
