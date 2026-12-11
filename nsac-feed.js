// Rebuilds the old weather.nsac.co.nz data files from the station's new web page.
//
// In December 2026 weather.nsac.co.nz was rebuilt as an HTTPS ASP.NET site and
// the plain data files (NEmetData.txt, awibexport.txt, cams/CamInfo.txt) were
// removed. The only machine-friendly view left is the live fragment the page
// refreshes itself from, https://weather.nsac.co.nz/?handler=Live, which is HTML.
//
// This module reads that fragment and produces JSON in the same shape as the
// old files, so the site, the traffic map and the database monitor keep working
// unchanged. Keys the new page doesn't publish are simply left out, except
// rain0total, which comes from the station's WeatherLink data (see below).

const https = require('https');

const LIVE_URL = 'https://weather.nsac.co.nz/?handler=Live';
// Same station's WeatherLink widget data. Used only for the running rain total,
// which the club page doesn't publish. Unofficial endpoint, so it's optional:
// if it fails or goes stale the feed is built without it.
const WEATHERLINK_URL = 'https://www.weatherlink.com/embeddablePage/getData/1f656e0f238e42d59f0a6e5534af8cb2';
const WEATHERLINK_MAX_AGE = 15 * 60 * 1000;
const VARIATION = 19; // NZNE, degrees east. The new page shows magnetic; the old feed was true.

// Old URLs (as the clients still request them) -> builder.
const LEGACY = {
    'http://weather.nsac.co.nz/NEmetData.txt': toMetData,
    'http://weather.nsac.co.nz/awibexport.txt': toNotice,
    'http://weather.nsac.co.nz/cams/CamInfo.txt': toCamInfo,
};

function legacyBuilder(targetUrl) {
    try {
        const u = new URL(targetUrl);
        u.search = '';
        // Accept http or https spellings of the old files.
        const key = 'http://' + u.host + u.pathname;
        return LEGACY[key] || null;
    } catch {
        return null;
    }
}

function fetchText(target) {
    return new Promise((resolve, reject) => {
        const req = https.get(target, {
            headers: { 'User-Agent': 'nzne-weather-proxy', 'Cache-Control': 'no-cache' },
            timeout: 20000,
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                if (res.statusCode < 200 || res.statusCode >= 300) {
                    reject(new Error(`Upstream returned ${res.statusCode} for ${target}`));
                    return;
                }
                resolve(Buffer.concat(chunks).toString('utf8'));
            });
        });
        req.on('timeout', () => req.destroy(new Error(`Timed out fetching ${target}`)));
        req.on('error', reject);
    });
}

// ---------- small HTML helpers ----------

function decode(s) {
    return String(s)
        .replace(/<[^>]*>/g, ' ')
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
        .replace(/[\s ]+/g, ' ')
        .trim();
}

function num(s) {
    const m = String(s == null ? '' : s).match(/-?\d+(?:\.\d+)?/);
    return m ? Number(m[0]) : null;
}

const pad2 = (n) => String(n).padStart(2, '0');
const toTrue = (mag) => mag == null ? null : ((mag + VARIATION) % 360 + 360) % 360;

// The detail tiles: <span class="wvalue">4 kts</span><br>Current Wind
function tiles(html) {
    const out = {};
    const re = /<span class="wvalue">([\s\S]*?)<\/span>\s*<br\s*\/?>([^<]*)</g;
    let m;
    while ((m = re.exec(html))) out[decode(m[2]).toLowerCase()] = decode(m[1]);
    return out;
}

// "Details at NZDT 0802 12/12/2026" -> local date and time parts
function sampleTime(html) {
    const m = html.match(/Details at\s+\w+\s+(\d{2})(\d{2})\s+(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (!m) return null;
    return { hh: m[1], mm: m[2], DD: pad2(m[3]), MM: pad2(m[4]), YYYY: m[5] };
}

// Wind charts are inline SVG on fixed axes. Read the gridline labels so a
// change of scale on the station's side doesn't silently skew the numbers.
function chartSeries(html, label, pointsFrom) {
    const start = html.indexOf(`aria-label="${label}"`);
    if (start < 0) return null;
    const end = html.indexOf('</svg>', start);
    const svg = html.slice(start, end < 0 ? undefined : end);

    // Value axis: <text class="axis" x="431" y="166.7" ...>10</text> (labels to the right)
    const yTicks = [...svg.matchAll(/<text class="axis" x="4\d\d(?:\.\d+)?" y="([\d.]+)"[^>]*>([^<]*)<\/text>/g)]
        .map(m => ({ px: +m[1], v: +m[2] })).filter(t => isFinite(t.v));
    // Time axis: <text class="axis" x="355.8" y="246" ...>10</text> (minutes ago)
    const xTicks = [...svg.matchAll(/<text class="axis" x="([\d.]+)" y="2[4-9]\d(?:\.\d+)?"[^>]*>([^<]*)<\/text>/g)]
        .map(m => ({ px: +m[1], v: +m[2] })).filter(t => isFinite(t.v));
    if (yTicks.length < 2 || xTicks.length < 2) return null;

    const lin = (ticks) => {
        const a = ticks.reduce((p, t) => t.v < p.v ? t : p);
        const b = ticks.reduce((p, t) => t.v > p.v ? t : p);
        const k = (b.v - a.v) / (b.px - a.px);
        return (px) => a.v + (px - a.px) * k;
    };
    const yVal = lin(yTicks), xMin = lin(xTicks);

    // Index = minutes ago (0 = now), 0..60. Gaps in the station's data stay null.
    const series = new Array(61).fill(null);
    for (const [x, y] of pointsFrom(svg)) {
        const i = Math.round(xMin(x));
        if (i >= 0 && i <= 60) series[i] = yVal(y);
    }
    // Drop the trailing run of nulls so an empty chart gives an empty array.
    while (series.length && series[series.length - 1] == null) series.pop();
    return series;
}

const polylinePoints = (svg) => [...svg.matchAll(/<polyline[^>]*points="([^"]*)"/g)]
    .flatMap(m => m[1].trim().split(/\s+/).map(p => p.split(',').map(Number)));
const circlePoints = (svg) => [...svg.matchAll(/<circle[^>]*cx="([\d.]+)"[^>]*cy="([\d.]+)"/g)]
    .map(m => [+m[1], +m[2]]);

// Statistics table cells, e.g. "21.3 <small> at 00:00</small> <br /> 18.3 <small> at 08:02</small>"
function statsRows(html) {
    const rows = {};
    const body = (html.match(/<table class="statsTable">([\s\S]*?)<\/table>/) || [])[1] || '';
    for (const tr of body.matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
        const cells = [...tr[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(c => c[1]);
        if (cells.length < 2) continue;
        const name = decode(cells[0]).toLowerCase();
        rows[name] = cells.slice(1).map(cell => cell.split(/<br\s*\/?>/).map(part => ({
            value: num(part.replace(/<small>[\s\S]*?<\/small>/g, '')),
            when: decode((part.match(/<small>([\s\S]*?)<\/small>/) || [])[1] || '').replace(/^at\s+/, ''),
        })));
    }
    return rows;
}

// "07:49" on the sample date -> "YYYYMMDDhhmm", the old feed's timestamp style.
function stampToday(when, t) {
    const m = String(when).match(/^(\d{1,2}):(\d{2})$/);
    return m && t ? `${t.YYYY}${t.MM}${t.DD}${pad2(m[1])}${m[2]}` : '';
}

// ---------- builders ----------

function toMetData(html) {
    const t = sampleTime(html);
    if (!t) throw new Error('Station page layout not recognised: no "Details at" time');
    const v = tiles(html);
    const out = {
        currYYYY: t.YYYY, currMM: t.MM, currDD: t.DD, currhh: t.hh, currmm: t.mm, currss: '00',
        mbsystemtimezone: 'Pacific/Auckland',
        source: LIVE_URL,
    };
    const put = (key, value) => { if (value != null && isFinite(value)) out[key] = value; };

    put('wind0wind', num(v['current wind']));
    put('wind0avgwind', num(v['10 min average']));
    put('wind0windmax10', num(v['10 min max']));
    put('wind0windmax60', num(v['60 min max']));
    put('wind0dir', toTrue(num(v['direction'])));
    const delta = String(v['10 min delta'] || '').match(/(\d+)\s*v\s*(\d+)/i);
    if (delta) { put('wind0dirmin10', toTrue(+delta[1])); put('wind0dirmax10', toTrue(+delta[2])); }

    put('th0temp', num(v['temp']));
    put('th0dew', num(v['dp']));
    put('th0hum', num(v['hum']));
    put('thb0seapress', num(v['msl hpa']));
    put('thb0press', num(v['actual hpa']));
    put('rain0rate', num(v['rain rate']));
    // The new page gives rain over the last 24 hours, not since midnight.
    put('rainds', num(v['24h rain']));
    put('rain24h', num(v['24h rain']));

    const round1 = (x) => x == null ? null : Math.round(x * 10) / 10;
    const wind = chartSeries(html, 'Wind Strength last 60 minutes', polylinePoints);
    if (wind) out.windtrend = wind.map(round1);
    const dir = chartSeries(html, 'Wind Direction last 60 minutes', circlePoints);
    if (dir) out.winddirtrend = dir.map(d => d == null ? null : Math.round(toTrue(Math.round(d)) || 360));

    // Historical statistics: columns are Today, This Mth, This Yr, All Time.
    const s = statsRows(html);
    const cell = (row, col, part = 0) => ((s[row] || [])[col] || [])[part] || {};
    put('winddm', cell('kts max', 0).value);
    put('windmm', cell('kts max', 1).value);
    put('windym', cell('kts max', 2).value);
    put('tempdm', cell('temp max °c min', 0, 0).value);
    put('tempdmin', cell('temp max °c min', 0, 1).value);
    put('tempmm', cell('temp max °c min', 1, 0).value);
    put('tempmmin', cell('temp max °c min', 1, 1).value);
    put('tempym', cell('temp max °c min', 2, 0).value);
    put('tempymin', cell('temp max °c min', 2, 1).value);
    put('pressdm', cell('press max min', 0, 0).value);
    put('pressdmin', cell('press max min', 0, 1).value);
    put('pressmm', cell('press max min', 1, 0).value);
    put('pressmmin', cell('press max min', 1, 1).value);
    put('pressym', cell('press max min', 2, 0).value);
    put('pressymin', cell('press max min', 2, 1).value);
    put('humdm', cell('hum% max min', 0, 0).value);
    put('humdmin', cell('hum% max min', 0, 1).value);
    out.tempdmt = stampToday(cell('temp max °c min', 0, 0).when, t);
    out.tempdmint = stampToday(cell('temp max °c min', 0, 1).when, t);
    out.winddmt = stampToday(cell('kts max', 0).when, t);

    // "Last rain 08:02 on 12/12/26" -> "202612120802"
    const lr = html.match(/Last rain\s*<span>\s*(\d{1,2}):(\d{2})\s+on\s+(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
    if (lr) {
        const yyyy = lr[5].length === 2 ? '20' + lr[5] : lr[5];
        out.rainlast = `${yyyy}${pad2(lr[4])}${pad2(lr[3])}${pad2(lr[1])}${lr[2]}`;
    }
    return out;
}

function toNotice(html) {
    const block = (html.match(/<div class="noticeText[^"]*">([\s\S]*?)<\/div>/) || [])[1] || '';
    const text = [...block.matchAll(/<p>([\s\S]*?)<\/p>/g)].map(p => decode(p[1])).filter(Boolean).join(' ')
        // The station splits web addresses at the dots ("gopreflight. co. nz"); join them back up.
        .replace(/(\w)\.\s+(co|com|org|net|govt)\.\s+(nz|au)\b/gi, '$1.$2.$3');
    return { NoticeText: text };
}

// The new page shows no camera images ("currently unavailable") and has no
// camera index. Report no cameras rather than an error, so the page simply
// shows its cameras-unavailable note.
function toCamInfo() {
    return { TimeStamp: null, Cameras: [] };
}

// WeatherLink's seasonalRain -> rain0total, the running total the database
// uses for rain totals. It resets once a season; the history API already
// ignores negative steps, so a reset doesn't produce bogus rain.
function weatherLinkRain(json, now = Date.now()) {
    const d = JSON.parse(json);
    if (d.rainUnits !== 'mm') throw new Error(`WeatherLink rain units are ${d.rainUnits}, expected mm`);
    if (!(now - Number(d.lastReceived) < WEATHERLINK_MAX_AGE)) throw new Error('WeatherLink data is stale');
    const total = num(d.seasonalRain);
    if (total == null) throw new Error('WeatherLink has no seasonalRain');
    return total;
}

async function buildLegacy(targetUrl) {
    const builder = legacyBuilder(targetUrl);
    if (!builder) return null;
    if (builder !== toMetData) {
        return JSON.stringify(builder(await fetchText(LIVE_URL + '&_=' + Date.now())));
    }
    const [club, wl] = await Promise.allSettled([
        fetchText(LIVE_URL + '&_=' + Date.now()),
        fetchText(WEATHERLINK_URL),
    ]);
    if (club.status === 'rejected') throw club.reason;
    const out = toMetData(club.value);
    try {
        if (wl.status === 'rejected') throw wl.reason;
        out.rain0total = weatherLinkRain(wl.value);
    } catch (err) {
        console.warn('WeatherLink rain total unavailable:', err.message);
    }
    return JSON.stringify(out);
}

module.exports = { legacyBuilder, buildLegacy, toMetData, toNotice, toCamInfo, weatherLinkRain, LIVE_URL, WEATHERLINK_URL };
