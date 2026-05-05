// Apify SDK - toolkit for building Apify Actors
import { Actor } from 'apify';
import { CheerioCrawler, Dataset, KeyValueStore } from 'crawlee';

// NOTE: This Actor uses CheerioCrawler (static HTML). Airbnb is JS-heavy and may block scraping.
// If you need reliable data, set input.usePlaywright = true and switch to PlaywrightCrawler.

await Actor.init();

const input = (await Actor.getInput()) ?? {};
const {
    startUrls = ['https://www.airbnb.com/s/Seattle--WA--United-States/homes'],
    locations = ['Seattle, WA'],
    dateRange = ['2026-06-01', '2026-06-30'],
    minNights = 1,
    maxResultsPerLocation = 200,
    occupancyThreshold = 60,
    minReviews = 5,
    usePlaywright = false
} = input;

// For rotating IPs / avoiding blocks
const proxyConfiguration = await Actor.createProxyConfiguration();

const kvStore = await KeyValueStore.open();
const previousData = (await kvStore.getValue('previousHeatmap')) || {};

const dataset = Dataset;
const log = Actor.getLogger();

if (usePlaywright) {
    log.warning('usePlaywright set true but this template uses CheerioCrawler. Consider switching to PlaywrightCrawler for production.');
}

// Helper parsers
function parsePrice(text) {
    const m = (text || '').match(/[\$]?([\d,]+\.?\d*)/);
    return m ? parseFloat(m[1].replace(/,/g, '')) : 0;
}

function parseOccupancyFromText(text) {
    // Heuristic: try to find occupancy-like percent or calendar availability heuristic.
    const m = (text || '').match(/(\d{1,3})\s*%/);
    return m ? parseInt(m[1]) : null;
}

// Collect neighborhood aggregates
const heatmap = {}; // key: location|neighborhood -> { occupancySum, adrSum, count }

const crawler = new CheerioCrawler({
    proxyConfiguration,
    maxRequestsPerCrawl,
    async requestHandler({ request, $, log }) {
        log.info('Processing', { url: request.loadedUrl });

        // Try to extract listing cards or search results
        // Note: selectors below are best-effort for static content and will need adjustment per actual page
        $('[itemprop="itemListElement"], [data-testid="listing-card"], [class*="searchResult"]').each((i, el) => {
            if (i >= maxResultsPerLocation) return;

            const $el = $(el);
            // Listing URL
            const href = $el.find('a').attr('href') || $el.find('a').attr('data-href') || '';
            const listingUrl = href.startsWith('http') ? href : (href ? `https://www.airbnb.com${href}` : request.loadedUrl);

            // Title & neighborhood (best-effort)
            const title = $el.find('[itemprop="name"]').text().trim() || $el.find('.listing-name').text().trim();
            const neighborhood = $el.find('.neighborhood, .listing-location').text().trim() || 'Unknown';

            // Price (per night)
            const priceText = $el.find('.price, [data-testid="price"]').text().trim();
            const adr = parsePrice(priceText) || 0;

            // Reviews / occupancy hints
            const reviewsText = $el.find('.reviews, .rating').text().trim();
            const reviewsCountMatch = (reviewsText || '').match(/(\d+)\s+reviews?/i);
            const reviewsCount = reviewsCountMatch ? parseInt(reviewsCountMatch[1]) : 0;

            // Attempt to find occupancy estimate from visible text
            let occupancy = null;
            const availabilityText = $el.text();
            const occFromText = parseOccupancyFromText(availabilityText);
            if (occFromText !== null) occupancy = occFromText;

            // Fallback: if listing has many reviews we estimate higher occupancy
            if (occupancy === null) {
                occupancy = reviewsCount >= 50 ? 80 : reviewsCount >= 20 ? 65 : reviewsCount >= 5 ? 45 : 25;
            }

            // Normalize neighborhood key per location (use query param or provided location)
            const location = request.userData?.location || locations[0];

            const key = `${location}||${neighborhood || 'Unknown'}`;
            if (!heatmap[key]) heatmap[key] = { occupancySum: 0, adrSum: 0, count: 0, listings: [] };

            heatmap[key].occupancySum += occupancy;
            heatmap[key].adrSum += adr;
            heatmap[key].count += 1;
            heatmap[key].listings.push({ listingUrl, title, adr, occupancy, reviewsCount });
        });
    },
    errorHandler: async ({ request, error, log }) => {
        log.warning('Request failed', { url: request.loadedUrl, error: error.message });
    }
});

// Enqueue start URLs, annotate with location if possible
for (const url of startUrls) {
    await crawler.addRequests([{ url, userData: { location: locations[0] } }]);
}

await crawler.run();

// Process heatmap aggregates and push to dataset
for (const [key, data] of Object.entries(heatmap)) {
    const [location, neighborhood] = key.split('||');
    const avgOccupancy = data.count ? Math.round((data.occupancySum / data.count) * 10) / 10 : 0;
    const avgADR = data.count ? Math.round((data.adrSum / data.count) * 100) / 100 : 0;

    // Simplified estimated yield calculation: (avgOccupancy% * avgADR * 365 days) / propertyPricePlaceholder
    // In practice you need property price and expenses; here we output estimated gross revenue and a heuristic yield.
    const estimatedGrossRevenue = (avgOccupancy / 100) * avgADR * 365;
    // Heuristic property price placeholder (user should replace with actual market price or pull from APIs)
    const assumedPropertyPrice = 300000;
    const estimatedYieldPercent = Math.round((estimatedGrossRevenue / assumedPropertyPrice) * 100 * 10) / 10;

    await Dataset.pushData({
        location,
        neighborhood,
        avgOccupancy,
        avgDailyRate: `$${avgADR}`,
        estimatedYield: estimatedYieldPercent,
        listingsCount: data.count,
        sampleListings: data.listings.slice(0, 3)
    });
}

// Save heatmap to KV for next runs
await kvStore.setValue('previousHeatmap', heatmap);

log.info('Heatmap generation completed', { neighborhoods: Object.keys(heatmap).length });

await Actor.exit();