// ======================================================
// CONSTANTS
// ======================================================

const DEFAULT_BASE_URL = "https://watchanimeworld.ro";

function getBaseUrl(): string {
    try {
        const v = $getUserPreference("baseUrl");
        if (v && v.trim().length > 0) {
            const cleaned = v.trim().replace(/\/+$/, "");
            // Auto-migrate a saved preference that still points at the dead .one host
            if (/watchanimeworld\.one$/i.test(cleaned)) {
                return DEFAULT_BASE_URL;
            }
            return cleaned;
        }
    } catch (e) {}
    return DEFAULT_BASE_URL;
}

const SELECTORS = {
    // Broad enough for the animestream theme; old selectors kept as first choice
    SEARCH_ITEM: "article.post, article.item, article, .item, .anime, .post",
    SEARCH_TITLE: ".entry-title, h2, h3, .title",
    SEARCH_LINK: "a.lnk-blk, a[rel='bookmark'], a",

    EPISODE_ITEM: "article.episodes, .eplister li, .episodes-list li, .episode-item, .episodes li",
    EPISODE_LINK: "a.lnk-blk, a",
    EPISODE_NUMBER: ".num-epi, .episode-number, .ep-num",
    EPISODE_TITLE: ".entry-title, .episode-title, .title"
};

const HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8"
};

// ======================================================
// EPISODE NUMBER PARSER
// ======================================================

function extractEpisodeInfo(url: string, title: string): { season: number; episode: number } | null {
    const input = decodeURIComponent(url + " " + title);

    let match = input.match(/(?:^|[^\d])(\d{1,2})x(\d{1,4})(?:[^\d]|$)/i);
    if (match) return { season: parseInt(match[1], 10), episode: parseInt(match[2], 10) };

    match = input.match(/s(?:eason)?\s*0*(\d+)\D+e(?:p(?:isode)?)?\s*0*(\d+)/i);
    if (match) return { season: parseInt(match[1], 10), episode: parseInt(match[2], 10) };

    match = input.match(/(?:episode|ep)\s*[-:#.]?\s*0*(\d+(?:\.\d+)?)/i);
    if (match) return { season: 1, episode: Math.floor(parseFloat(match[1])) };

    // Last resort: a bare number in the slug, e.g. /naruto-shippuden-episode-213/
    match = input.match(/-(\d{1,4})(?:\/|$|\s)/);
    if (match) return { season: 1, episode: parseInt(match[1], 10) };

    return null;
}

// ======================================================
// ROBUST JSON OBJECT EXTRACTION (balanced braces)
// ======================================================

function extractJsonObject(html: string, marker: string): any | null {
    const idx = html.indexOf(marker);
    if (idx === -1) return null;

    // Find first '{' after the marker
    let start = -1;
    for (let i = idx + marker.length; i < html.length; i++) {
        if (html[i] === "{") { start = i; break; }
    }
    if (start === -1) return null;

    let depth = 0;
    let inString = false;
    let quoteChar = "";
    let escaped = false;

    for (let i = start; i < html.length; i++) {
        const ch = html[i];
        if (inString) {
            if (escaped) { escaped = false; continue; }
            if (ch === "\\") { escaped = true; continue; }
            if (ch === quoteChar) { inString = false; }
            continue;
        }
        if (ch === '"' || ch === "'") { inString = true; quoteChar = ch; continue; }
        if (ch === "{") depth++;
        else if (ch === "}") {
            depth--;
            if (depth === 0) {
                const raw = html.slice(start, i + 1);
                try {
                    return JSON.parse(raw);
                } catch (e) {
                    return null;
                }
            }
        }
    }
    return null;
}

// ======================================================
// PARSER
// ======================================================

class Parser {

    async searchAnime(query: string): Promise<$app.SearchResult[]> {
        const normalizedQuery = query
            .replace(/:/g, " ")
            .replace(/\bShippuuden\b/gi, "Shippuden")
            .replace(/\s+/g, " ")
            .trim();

        // FIX: post_type=anime — the /anime archive is 404, so plain ?s= returns nothing
        const searchUrl = `${getBaseUrl()}/?post_type=anime&s=${encodeURIComponent(normalizedQuery)}`;

        const req = await fetch(searchUrl, { headers: HEADERS });
        if (!req.ok) {
            throw new Error(`Search failed: ${req.status}`);
        }
        const html = await req.text();
        const $ = LoadDoc(html);

        const results: $app.SearchResult[] = [];
        const items = $(SELECTORS.SEARCH_ITEM);

        items.each((_i: number, s: any) => {
            const titleEl = s.find(SELECTORS.SEARCH_TITLE).first();
            let title = titleEl.text().trim();
            // Light cleanup only — do not strip language/season markers
            title = title.replace(/\s+/g, " ").replace(/[\(\)-]+$/, "").trim();
            if (!title) return;

            const linkEl = s.find(SELECTORS.SEARCH_LINK).first();
            let url = linkEl.attr("href");
            if (!url) return;

            if (url.startsWith("/")) url = `${getBaseUrl()}${url}`;
            else if (!url.startsWith("http")) url = `${getBaseUrl()}/${url}`;

            // Skip individual episode links
            if (url.includes("/episode/")) return;
            if (results.some(r => r.url === url)) return;

            results.push({
                id: url,
                title: title,
                url: url,
                subOrDub: "dub"
            });
        });

        return results;
    }

    private parseEpisodesFromHtml(html: string, seenUrls: Set<string>): $app.EpisodeDetails[] {
        const $ = LoadDoc(html);
        const episodes: $app.EpisodeDetails[] = [];

        // Strategy 1: structured episode items
        $(SELECTORS.EPISODE_ITEM).each((_i: number, s: any) => {
            const epUrl = s.find(SELECTORS.EPISODE_LINK).first().attr("href");
            if (!epUrl || seenUrls.has(epUrl)) return;

            const numStr = s.find(SELECTORS.EPISODE_NUMBER).first().text().trim();
            const epTitle = s.find(SELECTORS.EPISODE_TITLE).first().text().trim();

            const info = extractEpisodeInfo(epUrl, numStr + " " + epTitle);
            if (!info) return;

            seenUrls.add(epUrl);
            episodes.push({
                id: epUrl,
                number: info.episode,
                url: epUrl,
                title: epTitle || `Season ${info.season} Episode ${info.episode}`
            });
        });

        // Strategy 2: fallback — any link whose URL contains /episode/
        if (episodes.length === 0) {
            $("a[href*='/episode/']").each((_i: number, el: any) => {
                let href = el.attr("href");
                if (!href || seenUrls.has(href)) return;

                if (href.startsWith("/")) href = `${getBaseUrl()}${href}`;
                else if (!href.startsWith("http")) href = `${getBaseUrl()}/${href}`;

                const text = el.text().trim();
                const info = extractEpisodeInfo(href, text);
                if (!info) return;

                seenUrls.add(href);
                episodes.push({
                    id: href,
                    number: info.episode,
                    url: href,
                    title: text || `Episode ${info.episode}`
                });
            });
        }

        return episodes;
    }

    async getEpisodes(url: string): Promise<$app.EpisodeDetails[]> {
        const req = await fetch(url, { headers: HEADERS });
        if (!req.ok) {
            throw new Error(`Failed to fetch episodes: ${req.status}`);
        }
        const html = await req.text();

        const seenUrls = new Set<string>();
        const episodes = this.parseEpisodesFromHtml(html, seenUrls);

        // Seanime expects oldest-first order
        episodes.sort((a, b) => a.number - b.number);
        return episodes;
    }

    async extractVideoSources(episodeUrl: string): Promise<$app.EpisodeServer[]> {
        const req = await fetch(episodeUrl, { headers: HEADERS });
        if (!req.ok) {
            throw new Error(`Failed to fetch episode page: ${req.status}`);
        }
        const html = await req.text();
        const $ = LoadDoc(html);

        // Primary: the current AbyssPlayer embed on /dub-player/
        let iframeSrc = $('iframe[src*="/dub-player/"]').attr("src");

        // Fallback: any iframe that is not about:blank
        if (!iframeSrc) {
            $("iframe").each((_i: number, el: any) => {
                if (iframeSrc) return;
                const src = el.attr("src") || el.attr("data-src");
                if (src && !src.startsWith("about:")) iframeSrc = src;
            });
        }

        if (!iframeSrc) {
            throw new Error("Could not find video player iframe.");
        }

        let embedUrl: string;
        try {
            embedUrl = new URL(iframeSrc, episodeUrl).toString();
        } catch (_) {
            throw new Error("Invalid video player iframe URL.");
        }

        const embedReq = await fetch(embedUrl, {
            headers: { ...HEADERS, "Referer": episodeUrl }
        });
        if (!embedReq.ok) {
            throw new Error(`Player request failed: ${embedReq.status}`);
        }
        const embedHtml = await embedReq.text();

        // Robust extraction of `var CONFIG = {...};` (handles nested braces)
        const config = extractJsonObject(embedHtml, "var CONFIG");
        if (!config) {
            throw new Error("Could not parse AbyssPlayer CONFIG from embed.");
        }

        const servers: $app.EpisodeServer[] = [];

        if (config.ready && typeof config.ready === "object") {
            for (const langKey of Object.keys(config.ready)) {
                const videoId = config.ready[langKey];
                if (!config.prefix || !videoId) continue;

                let langName = langKey;
                if (config.lang && config.lang[langKey] && config.lang[langKey].name) {
                    langName = config.lang[langKey].name;
                }

                const streamUrl = String(config.prefix) + String(videoId);
                const cleanUrl = streamUrl.split("?")[0].toLowerCase();

                let sourceType = "unknown";
                if (cleanUrl.endsWith(".m3u8")) sourceType = "m3u8";
                else if (cleanUrl.endsWith(".mp4")) sourceType = "mp4";

                let origin = "";
                try { origin = new URL(embedUrl).origin; } catch (_) {}

                servers.push({
                    server: `AbyssPlayer (${langName})`,
                    headers: {
                        "Referer": embedUrl,
                        "Origin": origin,
                        "User-Agent": HEADERS["User-Agent"]
                    },
                    videoSources: [{
                        url: streamUrl,
                        type: sourceType,
                        quality: "auto",
                        subtitles: []
                    }]
                });
            }
        }

        if (servers.length === 0) {
            throw new Error("No ready streams found in AbyssPlayer config.");
        }

        return servers;
    }
}

// ======================================================
// SEANIME PROVIDER
// ======================================================

class Provider implements $app.AnimeProvider {

    private parser = new Parser();

    getSettings(): $app.Settings {
        return {
            episodeServers: [
                "AbyssPlayer (Hindi)",
                "AbyssPlayer (Tamil)",
                "AbyssPlayer (Telugu)",
                "AbyssPlayer (Malayalam)",
                "AbyssPlayer (Bengali)",
                "AbyssPlayer (English)",
                "AbyssPlayer (Japanese)"
            ],
            supportsDub: true
        };
    }

    async search(opts: $app.SearchOptions): Promise<$app.SearchResult[]> {
        try {
            return await this.parser.searchAnime(opts.query);
        } catch (e: any) {
            throw String(e.message || e);
        }
    }

    async findEpisodes(id: string): Promise<$app.EpisodeDetails[]> {
        try {
            return await this.parser.getEpisodes(id);
        } catch (e: any) {
            throw String(e.message || e);
        }
    }

    async findEpisodeServer(
        episode: $app.EpisodeDetails,
        server: string
    ): Promise<$app.EpisodeServer> {
        try {
            const servers = await this.parser.extractVideoSources(episode.id);

            // 1. Exact match
            let selected = servers.find(s => s.server === server);

            // 2. Case-insensitive match
            if (!selected) {
                selected = servers.find(
                    s => s.server.toLowerCase() === server.toLowerCase()
                );
            }

            // 3. Language substring match, e.g. "AbyssPlayer (Hindi)" -> "hindi"
            if (!selected) {
                const m = server.match(/\(([^)]+)\)/);
                const lang = m ? m[1].toLowerCase() : null;
                if (lang) {
                    selected = servers.find(s =>
                        s.server.toLowerCase().includes(lang)
                    );
                }
            }

            // 4. Explicit default only
            if (!selected && server === "default" && servers.length > 0) {
                selected = servers[0];
            }

            // 5. Never silently fall back to the first server
            if (!selected) {
                const available = servers.map(s => s.server).join(", ");
                throw new Error(
                    `Requested server "${server}" is unavailable. Available: ${available}`
                );
            }

            return selected;
        } catch (e: any) {
            throw String(e.message || e);
        }
    }
}
