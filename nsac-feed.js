// Rebuilds the old weather.nsac.co.nz data files from the station's web pages.
//
// In December 2026 weather.nsac.co.nz was rebuilt as an HTTPS ASP.NET site and
// the plain data files (NEmetData.txt, awibexport.txt, cams/CamInfo.txt) were
// removed. What is left is HTML:
//   /?handler=Live  the live fragment the page refreshes itself from each minute
//   /statistics     the highs and lows table
//
// This module reads those pages and produces JSON in the same shape as the old
// files, so the site, the traffic map and the database monitor keep working
// unchanged. Keys the pages don't publish are simply left out, except
// rain0total, which comes from the station's WeatherLink data (see below).
//
// The site has been redesigned more than once, so values are found by their
// on-page labels rather than by exact markup. Both the first (11 Dec) and second
// (18 Dec) layouts are understood; see the test file for samples of each.

const https = require('https');

const SITE = 'https://weather.nsac.co.nz';
const LIVE_URL = SITE + '/?handler=Live';
const STATS_URL = SITE + '/statistics';
// Same station's WeatherLink widget data. Used only for the running rain total,
// which the club pages don't publish. Unofficial endpoint, so it's optional:
// if it fails or goes stale the feed is built without it.
const WEATHERLINK_URL = 'https://www.weatherlink.com/embeddablePage/getData/1f656e0f238e42d59f0a6e5534af8cb2';
const WEATHERLINK_MAX_AGE = 15 * 60 * 1000;
const VARIATION = 19; // NZNE, degrees east. The pages show magnetic; the old feed was true.
const TZ = 'Pacific/Auckland';

// Old URLs (as the clients still request them) -> builder.
const LEGACY = {
    'http://weather.nsac.co.nz/NEmetData.txt': 'metdata',
    'http://weather.nsac.co.nz/awibexport.txt': 'notice',
    'http://weather.nsac.co.nz/cams/CamInfo.txt': 'caminfo',
};

function legacyBuilder(targetUrl) {
    try {
        const u = new URL(targetUrl);
        // Accept http or https spellings of the old files.
        return LEGACY['http://' + u.host + u.pathname] || null;
    } catch {
        return null;
    }
}

const FETCH_DEADLINE_MS = 10000; // short, so a dead station server falls back to WeatherLink quickly

function fetchText(target) {
    return new Promise((resolve, reject) => {
        let done = false;
        const finish = (fn, value) => { if (!done) { done = true; clearTimeout(deadline); fn(value); } };
        const req = https.get(target, {
            headers: { 'User-Agent': 'nzne-weather-proxy', 'Cache-Control': 'no-cache' },
            timeout: FETCH_DEADLINE_MS,
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('error', (err) => finish(reject, err));
            res.on('end', () => {
                if (res.statusCode < 200 || res.statusCode >= 300) {
                    finish(reject, new Error(`Upstream returned ${res.statusCode} for ${target}`));
                    return;
                }
                finish(resolve, Buffer.concat(chunks).toString('utf8'));
            });
        });
        // A hard limit on the whole request: the socket timeout alone only notices silence.
        const deadline = setTimeout(() => {
            finish(reject, new Error(`Timed out fetching ${target}`));
            req.destroy();
        }, FETCH_DEADLINE_MS);
        req.on('timeout', () => req.destroy(new Error(`Timed out fetching ${target}`)));
        req.on('error', (err) => finish(reject, err));
    });
}

// ---------- small HTML helpers ----------

function decode(s) {
    return String(s)
        .replace(/<[^>]*>/g, ' ')
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
        .replace(/&nbsp;/g, ' ').replace(/&middot;/g, '·')
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
        .replace(/[\s\u00a0]+/g, ' ')
        .trim();
}

function num(s) {
    const m = String(s == null ? '' : s).match(/-?\d+(?:\.\d+)?/);
    return m ? Number(m[0]) : null;
}
function nums(s) {
    return (String(s == null ? '' : s).match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
}

const pad2 = (n) => String(n).padStart(2, '0');
const toTrue = (mag) => mag == null ? null : ((mag + VARIATION) % 360 + 360) % 360;
const norm = (label) => decode(label).toLowerCase().replace(/[*:]/g, '').replace(/\s+/g, ' ').trim();

// Every labelled value on the page, as { label: { value, sub } }. Understands:
//   first layout:  <span class="wvalue">4 kts</span><br>Current Wind
//   second layout: <h2 class="field__label">Rain</h2><p class="field__value">0.0 mm/hr</p><p class="field__sub">…</p>
//                  <dt>10 min avg</dt><dd>5</dd>
function labelled(html) {
    const out = {};
    const add = (label, value, sub) => {
        const k = norm(label);
        if (k && !(k in out)) out[k] = { value: decode(value), sub: sub == null ? '' : decode(sub) };
    };
    for (const m of html.matchAll(/<span class="wvalue">([\s\S]*?)<\/span>\s*<br\s*\/?>([^<]*)</g)) add(m[2], m[1]);
    for (const m of html.matchAll(/class="field__label"[^>]*>([\s\S]*?)<\/h\d>\s*<p class="field__value"[^>]*>([\s\S]*?)<\/p>(?:\s*<p class="field__sub"[^>]*>([\s\S]*?)<\/p>)?/g)) add(m[1], m[2], m[3]);
    for (const m of html.matchAll(/<dt[^>]*>([\s\S]*?)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/g)) add(m[1], m[2]);
    return out;
}

// First label (exact, then by prefix) that the page has.
function pick(fields, ...names) {
    for (const n of names) if (fields[n]) return fields[n];
    for (const n of names) {
        const k = Object.keys(fields).find(key => key.startsWith(n));
        if (k) return fields[k];
    }
    return null;
}

// Today's date in New Zealand as { YYYY, MM, DD }, optionally shifted by days.
function nzDate(now, shiftDays = 0) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-NZ', {
        timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(now + shiftDays * 86400e3)).map(p => [p.type, p.value]));
    return { YYYY: parts.year, MM: parts.month, DD: parts.day, hh: parts.hour, mm: parts.minute };
}

// The sample time. The first layout gave a date ("Details at NZDT 0802 12/12/2026");
// the second gives only the time ("taken 0756 NZDT"), so the date is today in NZ,
// or yesterday if that time would be in the future (a reading taken just before midnight).
function sampleTime(html, now = Date.now()) {
    let m = html.match(/Details at\s+\w+\s+(\d{2})(\d{2})\s+(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (m) return { hh: m[1], mm: m[2], DD: pad2(m[3]), MM: pad2(m[4]), YYYY: m[5] };
    m = decode(html).match(/\btaken\s+(\d{2}):?(\d{2})\s+NZ[DS]T\b/i) || decode(html).match(/\bAt\s+(\d{2}):?(\d{2})\s+NZ[DS]T\b/);
    if (!m) return null;
    const today = nzDate(now);
    const late = (+m[1]) * 60 + (+m[2]) > (+today.hh) * 60 + (+today.mm) + 5;
    const d = late ? nzDate(now, -1) : today;
    return { hh: m[1], mm: m[2], DD: d.DD, MM: d.MM, YYYY: d.YYYY };
}

// Wind charts are inline SVG on fixed axes. Read the gridline labels so a
// change of scale on the station's side doesn't silently skew the numbers.
function chartSeries(html, label, pointsFrom) {
    const start = html.indexOf(`aria-label="${label}"`);
    if (start < 0) return null;
    const end = html.indexOf('</svg>', start);
    const svg = html.slice(start, end < 0 ? undefined : end);

    // Value axis labels sit to the right of the plot; time axis labels sit below it.
    const ticks = [...svg.matchAll(/<text class="axis" x="([\d.]+)" y="([\d.]+)"[^>]*>([^<]*)<\/text>/g)]
        .map(m => ({ x: +m[1], y: +m[2], v: +m[3] })).filter(t => isFinite(t.v));
    const rightX = Math.max(...ticks.map(t => t.x));
    const bottomY = Math.max(...ticks.map(t => t.y));
    const yTicks = ticks.filter(t => t.x === rightX).map(t => ({ px: t.y, v: t.v }));
    const xTicks = ticks.filter(t => t.y === bottomY && t.x !== rightX).map(t => ({ px: t.x, v: t.v }));
    if (yTicks.length < 2 || xTicks.length < 2) return null;

    const lin = (tk) => {
        const a = tk.reduce((p, t) => t.v < p.v ? t : p);
        const b = tk.reduce((p, t) => t.v > p.v ? t : p);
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
    while (series.length && series[series.length - 1] == null) series.pop();
    return series;
}

const polylinePoints = (svg) => [...svg.matchAll(/<polyline[^>]*points="([^"]*)"/g)]
    .flatMap(m => m[1].trim().split(/\s+/).map(p => p.split(',').map(Number)));
const circlePoints = (svg) => [...svg.matchAll(/<circle class="trace"[^>]*cx="([\d.]+)"[^>]*cy="([\d.]+)"/g)]
    .map(m => [+m[1], +m[2]]);

// Statistics table -> { wind|temp|press|hum: [today, month, year, all time] },
// each cell a list of { value, when } (max first, then min).
function statsRows(html) {
    const rows = {};
    const body = (html.match(/<table class="stats(?:Table)?"[^>]*>([\s\S]*?)<\/table>/) || [])[1] || '';
    for (const tr of body.matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
        const cells = [...tr[1].matchAll(/<t([hd])[^>]*>([\s\S]*?)<\/t[hd]>/g)].map(c => c[2]);
        if (cells.length < 2) continue;
        const name = norm(cells[0]);
        const key = /^(wind|kts)/.test(name) ? 'wind' : /^temp/.test(name) ? 'temp'
            : /^press/.test(name) ? 'press' : /^hum/.test(name) ? 'hum' : null;
        if (!key) continue;
        rows[key] = cells.slice(1).map(cell => {
            // Second layout: one <span class="stats__value"> per figure. First: figures split by <br>.
            const parts = /stats__num/.test(cell)
                ? [...cell.matchAll(/<span class="stats__num">([^<]*)<\/span>\s*(?:<small>([\s\S]*?)<\/small>)?/g)].map(m => [m[1], m[2]])
                : cell.split(/<br\s*\/?>/).map(p => [p.replace(/<small>[\s\S]*?<\/small>/g, ''), (p.match(/<small>([\s\S]*?)<\/small>/) || [])[1]]);
            return parts.map(([v, w]) => ({ value: num(decode(v)), when: decode(w || '').replace(/^at\s+/, '') }));
        });
    }
    return rows;
}

// Since the 18 Dec redesign the station's month, year and all-time wind maxima
// read 1.944x their earlier values (27.8 -> 54.0 kts for 1 Dec), the factor
// between m/s and knots, while today's max still matches the live readings.
// Work out which units the table is in from the all-time record, whose value
// and date are known; if a new record has been set, fall back to plausibility.
const MS_TO_KTS = 1.94384;
const KNOWN_RECORD = { kts: 49.6, date: '17/09/24' };
const MAX_PLAUSIBLE_KTS = 75; // well above anything North Shore has logged
function windStatsFactor(allTime) {
    const v = allTime && allTime.value;
    if (v == null || !(v > 0)) return { factor: null, reason: 'unknown: no all-time wind max' };
    const near = (a, b) => Math.abs(a / b - 1) < 0.03;
    if (allTime.when === KNOWN_RECORD.date) {
        if (near(v, KNOWN_RECORD.kts)) return { factor: 1, reason: 'kts' };
        if (near(v, KNOWN_RECORD.kts * MS_TO_KTS)) return { factor: 1 / MS_TO_KTS, reason: 'converted: knots counted as m/s' };
        return { factor: null, reason: `unknown: all-time max ${v} on ${allTime.when}` };
    }
    // A new all-time record: trust it unless it is implausible in knots but fine once converted.
    if (v <= MAX_PLAUSIBLE_KTS) return { factor: 1, reason: 'kts (new record)' };
    if (v / MS_TO_KTS <= MAX_PLAUSIBLE_KTS) return { factor: 1 / MS_TO_KTS, reason: 'converted: implausible in kts' };
    return { factor: null, reason: `unknown: all-time max ${v}` };
}

// "07:49" on the sample date -> "YYYYMMDDhhmm", the old feed's timestamp style.
function stampToday(when, t) {
    const m = String(when).match(/^(\d{1,2}):(\d{2})$/);
    return m && t ? `${t.YYYY}${t.MM}${t.DD}${pad2(m[1])}${m[2]}` : '';
}

// ---------- builders ----------

function toMetData(html, statsHtml = html, now = Date.now()) {
    const t = sampleTime(html, now);
    if (!t) throw new Error('Station page layout not recognised: no reading time found');
    const f = labelled(html);
    const out = {
        currYYYY: t.YYYY, currMM: t.MM, currDD: t.DD, currhh: t.hh, currmm: t.mm, currss: '00',
        mbsystemtimezone: TZ,
        source: LIVE_URL,
    };
    const put = (key, value) => { if (value != null && isFinite(value)) out[key] = value; };
    const val = (...names) => (pick(f, ...names) || {}).value;

    put('wind0wind', num(val('current wind', 'now')));
    put('wind0avgwind', num(val('10 min average', '10 min avg')));
    put('wind0windmax10', num(val('10 min max')));
    put('wind0windmax60', num(val('60 min max')));
    put('wind0dir', toTrue(num(val('direction', 'wind °m'))));
    // Ten-minute direction range: "200v230" (first layout) or "Varying 270°–280°" (second).
    const range = String(val('10 min delta') || '').match(/(\d+)\s*v\s*(\d+)/i)
        || decode(html).match(/Varying\s+(\d+)°?\s*[–-]\s*(\d+)°?/i);
    if (range) { put('wind0dirmin10', toTrue(+range[1])); put('wind0dirmax10', toTrue(+range[2])); }
    // Ten-minute average direction, from the dial's description (second layout only).
    const avgDir = html.match(/aria-label="Wind from (\d+) degrees magnetic, 10 minute average/);
    if (avgDir) put('wind0avgdir', toTrue(+avgDir[1]));

    // Temperature and dew point: separate tiles (first layout) or "21 / 18 °C" (second).
    const td = nums(val('temp / dew point'));
    put('th0temp', td.length ? td[0] : num(val('temp')));
    put('th0dew', td.length > 1 ? td[1] : num(val('dp', 'dew point')));
    put('th0hum', num(val('hum', 'humidity')));
    put('thb0seapress', num(val('msl hpa', 'msl')));
    put('thb0press', num(val('actual hpa', 'actual pressure')));

    // Rain: rate, and rain over the last 24 hours (not since midnight).
    const rain = pick(f, 'rain');
    const rate = rain && /mm\/hr/.test(rain.value) ? num(rain.value) : num(val('rain rate'));
    put('rain0rate', rate);
    const day = rain && /mm in 24/.test(rain.sub) ? num(rain.sub) : num(val('24h rain'));
    put('rainds', day);
    put('rain24h', day);

    const round1 = (x) => x == null ? null : Math.round(x * 10) / 10;
    const wind = chartSeries(html, 'Wind Strength last 60 minutes', polylinePoints);
    if (wind) out.windtrend = wind.map(round1);
    const dir = chartSeries(html, 'Wind Direction last 60 minutes', circlePoints);
    if (dir) out.winddirtrend = dir.map(d => d == null ? null : (toTrue(Math.round(d)) || 360));

    // Historical statistics: columns are Today, This month, This year, All time.
    const s = statsRows(statsHtml);
    const cell = (row, col, part = 0) => ((s[row] || [])[col] || [])[part] || {};
    put('winddm', cell('wind', 0).value);
    // Month and year wind maxima, corrected if the table is off by the m/s to
    // knots factor (see windStatsFactor). Left out if the units can't be told.
    const wf = windStatsFactor(cell('wind', 3));
    if (wf.factor != null) {
        const fix = (v) => v == null ? null : Math.round(v * wf.factor * 10) / 10;
        put('windmm', fix(cell('wind', 1).value));
        put('windym', fix(cell('wind', 2).value));
        put('windall', fix(cell('wind', 3).value));
    }
    out.windstatsunits = wf.reason;
    put('tempdm', cell('temp', 0, 0).value);
    put('tempdmin', cell('temp', 0, 1).value);
    put('tempmm', cell('temp', 1, 0).value);
    put('tempmmin', cell('temp', 1, 1).value);
    put('tempym', cell('temp', 2, 0).value);
    put('tempymin', cell('temp', 2, 1).value);
    put('pressdm', cell('press', 0, 0).value);
    put('pressdmin', cell('press', 0, 1).value);
    put('pressmm', cell('press', 1, 0).value);
    put('pressmmin', cell('press', 1, 1).value);
    put('pressym', cell('press', 2, 0).value);
    put('pressymin', cell('press', 2, 1).value);
    put('humdm', cell('hum', 0, 0).value);
    put('humdmin', cell('hum', 0, 1).value);
    if (s.temp) {
        out.tempdmt = stampToday(cell('temp', 0, 0).when, t);
        out.tempdmint = stampToday(cell('temp', 0, 1).when, t);
    }
    if (s.wind) out.winddmt = stampToday(cell('wind', 0).when, t);

    // "Last rain 08:02 on 12/12/26" -> "202612120802"
    const lr = decode(statsHtml).match(/Last rain\s*(\d{1,2}):(\d{2})\s+on\s+(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
    if (lr) {
        const yyyy = lr[5].length === 2 ? '20' + lr[5] : lr[5];
        out.rainlast = `${yyyy}${pad2(lr[4])}${pad2(lr[3])}${pad2(lr[1])}${lr[2]}`;
    }

    // The station's whole statistics table, with dates, for the stats page:
    // { wind: { today: { max: { value, when } }, month: …, year: …, all: … }, temp: { today: { max, min } … } … }
    // Wind figures carry the same units correction as windmm/windym above.
    const cols = ['today', 'month', 'year', 'all'];
    const table = {};
    for (const row of ['wind', 'temp', 'press', 'hum']) {
        if (!s[row]) continue;
        table[row] = {};
        cols.forEach((col, i) => {
            const parts = s[row][i] || [];
            const entry = {};
            ['max', 'min'].forEach((kind, j) => {
                const p = parts[j];
                if (!p || p.value == null) return;
                let value = p.value;
                if (row === 'wind' && i > 0) {
                    if (wf.factor == null) return;
                    value = Math.round(value * wf.factor * 10) / 10;
                }
                entry[kind] = { value, when: p.when };
            });
            if (Object.keys(entry).length) table[row][col] = entry;
        });
    }
    const earliest = decode(statsHtml).match(/Earliest data\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/);
    if (Object.keys(table).length) {
        out.stationstats = { ...table, lastrain: out.rainlast || null, earliest: earliest ? earliest[1] : null };
    }
    return out;
}

function toNotice(html) {
    const block = (html.match(/<div class="(?:noticeText|notice__text)[^"]*">([\s\S]*?)<\/div>/) || [])[1] || '';
    const text = [...block.matchAll(/<p>([\s\S]*?)<\/p>/g)].map(p => decode(p[1])).filter(Boolean).join(' ')
        // The station has split web addresses at the dots ("gopreflight. co. nz"); join them back up.
        .replace(/(\w)\.\s+(co|com|org|net|govt)\.\s+(nz|au)\b/gi, '$1.$2.$3');
    return { NoticeText: text };
}

// Cameras: <a class="cam__link" href="/cams/east?v=1797620186" data-cam="East">
//            <img class="cam__img" src="/cams/east/thumbnail?v=1797620186" …>
// The v= number is the picture's Unix time. Names are relative to /cams/, the
// way the old CamInfo.txt gave them, so the site's existing code builds the URLs.
function toCamInfo(html) {
    const cams = [];
    let newest = 0;
    for (const m of html.matchAll(/(<a class="cam__link"[^>]*>)\s*<img[^>]*src="\/cams\/([^"?]+)/g)) {
        const [, link, lo] = m;
        const href = link.match(/href="\/cams\/([^"?]+)(?:\?v=(\d+))?"/);
        if (!href) continue;
        const [, hi, v] = href;
        const name = (link.match(/data-cam="([^"]*)"/) || [])[1];
        cams.push({ CamName: decode(name || hi), HiResName: hi, LoResName: lo });
        if (v) newest = Math.max(newest, +v * 1000);
    }
    return { TimeStamp: newest ? new Date(newest).toISOString() : null, Cameras: cams };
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

// ---------- WeatherLink fallback ----------
// When the club's page is down (it went offline on 23 Dec 2026) or its reading
// is stale, the main reading comes from the station's WeatherLink widget data
// instead. It is the same station but carries less: one wind speed and no
// gusts, no trends, and no notice or records. `source` says which was used, so
// the site can tell visitors.
const ELEVATION_M = 64.6; // NZNE, 212 ft
const STALE_MS = 20 * 60 * 1000;

// Dew point from temperature and relative humidity (Magnus formula).
function dewPoint(t, rh) {
    const a = 17.62, b = 243.12, g = Math.log(rh / 100) + a * t / (b + t);
    return Math.round(b * g / (a - g) * 10) / 10;
}

function toMetDataFromWeatherLink(json, now = Date.now()) {
    const d = JSON.parse(json);
    const when = Number(d.lastReceived);
    if (!(now - when < STALE_MS)) throw new Error('WeatherLink data is stale');
    if (d.windUnits && d.windUnits !== 'knots') throw new Error(`WeatherLink wind units are ${d.windUnits}`);
    if (d.barometerUnits && d.barometerUnits !== 'hPa') throw new Error(`WeatherLink pressure units are ${d.barometerUnits}`);
    if (d.tempUnits && !/C$/.test(d.tempUnits)) throw new Error(`WeatherLink temperature units are ${d.tempUnits}`);
    if (d.rainUnits && d.rainUnits !== 'mm') throw new Error(`WeatherLink rain units are ${d.rainUnits}`);
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-NZ', {
        timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(when)).map(p => [p.type, p.value]));
    const out = {
        currYYYY: parts.year, currMM: parts.month, currDD: parts.day, currhh: parts.hour, currmm: parts.minute, currss: parts.second,
        mbsystemtimezone: TZ,
        source: 'weatherlink',
    };
    const put = (key, value) => { if (value != null && isFinite(value)) out[key] = value; };
    const wind = num(d.wind);
    put('wind0wind', wind);
    put('wind0avgwind', wind);
    put('wind0dir', num(d.windDirection)); // WeatherLink gives true heading, as the old feed did
    const t = num(d.temperature), rh = num(d.humidity), sea = num(d.barometer);
    put('th0temp', t);
    put('th0hum', rh);
    if (t != null && rh > 0) put('th0dew', dewPoint(t, rh));
    put('thb0seapress', sea);
    // Station pressure from sea-level pressure and the field elevation (standard atmosphere).
    if (sea != null) put('thb0press', Math.round(sea * Math.pow(1 - 2.25577e-5 * ELEVATION_M, 5.25588) * 10) / 10);
    put('rainds', num(d.rain));
    put('rain0total', num(d.seasonalRain));
    put('tempdm', num(d.hiTemp));
    put('tempdmin', num(d.loTemp));
    // The day's high and low times, as YYYYMMDDhhmm like the club feed.
    const stamp = (ms) => {
        if (!ms) return null;
        const p = nzDate(Number(ms));
        return `${p.YYYY}${p.MM}${p.DD}${p.hh}${p.mm}`;
    };
    if (stamp(d.hiTempDate) && stamp(d.loTempDate)) {
        out.tempdmt = stamp(d.hiTempDate);
        out.tempdmint = stamp(d.loTempDate);
    }
    // WeatherLink's gust is the day's highest, the same figure as winddm.
    put('winddm', num(d.gust));
    return out;
}

// The club reading's age, from its local date and time.
function readingAge(out, now = Date.now()) {
    const local = Date.UTC(+out.currYYYY, +out.currMM - 1, +out.currDD, +out.currhh, +out.currmm, +(out.currss || 0));
    const nz = nzDate(now);
    const nowLocal = Date.UTC(+nz.YYYY, +nz.MM - 1, +nz.DD, +nz.hh, +nz.mm);
    return nowLocal - local;
}

const CLUB_RETRY_MS = 5 * 60 * 1000;
let clubDownUntil = 0;

async function buildLegacy(targetUrl) {
    const kind = legacyBuilder(targetUrl);
    if (!kind) return null;
    const bust = '&_=' + Date.now();
    if (kind === 'notice' || kind === 'caminfo') {
        // Only the club page has these; while it's down the proxy serves its last copy.
        if (Date.now() < clubDownUntil) throw new Error('club site down, retrying shortly');
        let html;
        try {
            html = await fetchText(LIVE_URL + bust);
        } catch (err) {
            clubDownUntil = Date.now() + CLUB_RETRY_MS;
            throw err;
        }
        return JSON.stringify(kind === 'notice' ? toNotice(html) : toCamInfo(html));
    }

    const settle = (p) => p.then(value => ({ status: 'fulfilled', value }), reason => ({ status: 'rejected', reason }));
    const wlP = settle(fetchText(WEATHERLINK_URL));
    // While the club site is known to be down, don't make every request wait for it to time out.
    const skipClub = Date.now() < clubDownUntil;
    const liveP = skipClub ? Promise.resolve({ status: 'rejected', reason: new Error('club site down, retrying shortly') }) : settle(fetchText(LIVE_URL + bust));
    const statsP = skipClub ? liveP : settle(fetchText(STATS_URL + '?_=' + Date.now()));
    const live = await liveP;
    // Only wait for the statistics page if the live page answered.
    const stats = live.status === 'fulfilled' ? await statsP : live;
    const wl = await wlP;
    let out = null, clubError = null;
    try {
        if (live.status === 'rejected') throw live.reason;
        // The live fragment held the statistics in the first layout; the second has a separate page.
        const statsHtml = stats.status === 'fulfilled' ? stats.value : live.value;
        if (stats.status === 'rejected') console.warn('Station statistics unavailable:', stats.reason.message);
        out = toMetData(live.value, statsHtml);
        if (readingAge(out) > STALE_MS) throw new Error(`club reading is stale (${out.currhh}:${out.currmm} on ${out.currDD}/${out.currMM})`);
    } catch (err) {
        clubError = err;
        // An unreachable or stale club site is retried after a few minutes.
        if (!skipClub) clubDownUntil = Date.now() + CLUB_RETRY_MS;
    }
    if (clubError) {
        // Fall back to WeatherLink; if that fails too, report the club's error.
        if (wl.status === 'fulfilled') {
            try {
                const fb = toMetDataFromWeatherLink(wl.value);
                console.warn(`Club page unavailable (${clubError.message}); using WeatherLink`);
                return JSON.stringify(fb);
            } catch (err) {
                console.warn('WeatherLink fallback unavailable:', err.message);
            }
        }
        throw clubError;
    }
    try {
        if (wl.status === 'rejected') throw wl.reason;
        out.rain0total = weatherLinkRain(wl.value);
    } catch (err) {
        console.warn('WeatherLink rain total unavailable:', err.message);
    }
    return JSON.stringify(out);
}

module.exports = {
    legacyBuilder, buildLegacy, toMetData, toNotice, toCamInfo, weatherLinkRain, windStatsFactor,
    toMetDataFromWeatherLink, readingAge, dewPoint, sampleTime, LIVE_URL, STATS_URL, WEATHERLINK_URL,
};
