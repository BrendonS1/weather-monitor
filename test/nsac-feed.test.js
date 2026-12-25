// Checks nsac-feed.js against saved copies of the station's pages.
// Run with: npm test   (or: node --test test/nsac-feed.test.js)
//
// When the station site changes again, save the new pages here
//   curl -s 'https://weather.nsac.co.nz/?handler=Live' > test/fixtures/live-YYYY-MM-DD.html
//   curl -s 'https://weather.nsac.co.nz/statistics'    > test/fixtures/statistics-YYYY-MM-DD.html
// and add a case below.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const feed = require('../nsac-feed');

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');

test('first layout (11 Dec 2026): everything on the live fragment', () => {
    const html = fixture('live-2026-12-11.html');
    const d = feed.toMetData(html, html, Date.UTC(2026, 11, 11, 19, 3));
    assert.deepEqual([d.currYYYY, d.currMM, d.currDD, d.currhh, d.currmm], ['2026', '12', '12', '08', '02']);
    assert.equal(d.wind0dir, 239); // 220°M + 19
    assert.equal(d.wind0avgwind, 4);
    assert.equal(d.wind0windmax10, 9);
    assert.equal(d.wind0windmax60, 12);
    assert.equal(d.wind0dirmin10, 219);
    assert.equal(d.wind0dirmax10, 249);
    assert.equal(d.th0temp, 18);
    assert.equal(d.th0dew, 17);
    assert.equal(d.th0hum, 91);
    assert.equal(d.thb0seapress, 1011);
    assert.equal(d.thb0press, 1004);
    assert.equal(d.rain0rate, 3.2);
    assert.equal(d.rainds, 8.8);
    assert.equal(d.windmm, 27.8, 'first layout was already in knots');
    assert.equal(d.windym, 38.3);
    assert.equal(d.windstatsunits, 'kts');
    assert.equal(d.stationstats.earliest, '03/09/19');
    assert.deepEqual(d.stationstats.wind.today, { max: { value: 11.6, when: '07:49' } });
    assert.equal(d.tempdm, 21.3);
    assert.equal(d.tempdmint, '202612120802');
    assert.equal(d.pressmmin, 1007);
    assert.equal(d.rainlast, '202612120802');
    assert.equal(d.windtrend.length, 60);
    assert.equal(d.winddirtrend.length, 60);
    assert.equal(feed.toNotice(html).NoticeText.endsWith('gopreflight.co.nz'), true);
    assert.deepEqual(feed.toCamInfo(html).Cameras, []);
});

test('second layout (18 Dec 2026): live fragment plus /statistics', () => {
    const html = fixture('live-2026-12-18.html');
    const stats = fixture('statistics-2026-12-18.html');
    // 18:57 UTC on 18 Dec is 07:57 NZDT on 19 Dec; the page says only "taken 0756 NZDT".
    const d = feed.toMetData(html, stats, Date.UTC(2026, 11, 18, 18, 57));
    assert.deepEqual([d.currYYYY, d.currMM, d.currDD, d.currhh, d.currmm], ['2026', '12', '19', '07', '56']);
    assert.equal(d.wind0dir, 289); // 270°M + 19
    assert.equal(d.wind0wind, 6);
    assert.equal(d.wind0avgwind, 5);
    assert.equal(d.wind0windmax10, 9);
    assert.equal(d.wind0windmax60, 10);
    assert.equal(d.wind0dirmin10, 289);
    assert.equal(d.wind0dirmax10, 299);
    assert.equal(d.th0temp, 21);
    assert.equal(d.th0dew, 18);
    assert.equal(d.th0hum, 86);
    assert.equal(d.thb0seapress, 1015);
    assert.equal(d.thb0press, 1008);
    assert.equal(d.rain0rate, 0);
    assert.equal(d.rainds, 0);
    assert.equal(d.winddm, 9.5);
    // The table says 54.0 and 74.4: knots treated as m/s. Converted back.
    assert.equal(d.windmm, 27.8);
    assert.equal(d.windym, 38.3);
    assert.equal(d.windall, 49.6);
    assert.equal(d.windstatsunits, 'converted: knots counted as m/s');
    assert.equal(d.wind0avgdir, 288); // 269°M + 19
    assert.deepEqual(d.stationstats.wind.month, { max: { value: 27.8, when: '01/12' } });
    assert.deepEqual(d.stationstats.wind.all, { max: { value: 49.6, when: '17/09/24' } });
    assert.deepEqual(d.stationstats.temp.today, { max: { value: 20.7, when: '07:53' }, min: { value: 18.1, when: '03:48' } });
    assert.deepEqual(d.stationstats.press.all, { max: { value: 1041, when: '08/10/22' }, min: { value: 972, when: '14/02/23' } });
    assert.deepEqual(d.stationstats.hum.year, { max: { value: 100, when: '21/04' }, min: { value: 32, when: '24/09' } });
    assert.equal(d.stationstats.lastrain, '202612162212');
    assert.equal(d.stationstats.earliest, '03/09/19');
    assert.equal(d.tempdm, 20.7);
    assert.equal(d.tempdmin, 18.1);
    assert.equal(d.tempdmt, '202612190753');
    assert.equal(d.tempmmin, 10.3);
    assert.equal(d.tempym, 27);
    assert.equal(d.pressdm, 1017);
    assert.equal(d.humdmin, 83);
    assert.equal(d.rainlast, '202612162212');
    assert.equal(d.windtrend.length, 60);
    assert.ok(d.windtrend.every(v => v == null || (v >= 0 && v <= 30)));
    assert.equal(d.winddirtrend.length, 60);
    assert.ok(d.winddirtrend.every(v => v == null || (v >= 1 && v <= 360)));

    assert.equal(feed.toNotice(html).NoticeText,
        'Aircraft should join overhead. Caution increased bird activity. All pilots must check operational notams.');

    const cams = feed.toCamInfo(html);
    assert.equal(cams.TimeStamp, '2026-12-18T18:56:26.000Z');
    assert.deepEqual(cams.Cameras, [
        { CamName: 'East', HiResName: 'east', LoResName: 'east/thumbnail' },
        { CamName: 'West', HiResName: 'west', LoResName: 'west/thumbnail' },
    ]);
});

test('a reading taken just before midnight keeps the previous date', () => {
    // 11:01 UTC on 18 Dec is 00:01 NZDT on 19 Dec.
    const t = feed.sampleTime('taken <span class="nowrap">2358 NZDT</span>', Date.UTC(2026, 11, 18, 11, 1));
    assert.deepEqual(t, { hh: '23', mm: '58', DD: '18', MM: '12', YYYY: '2026' });
});

test('an unrecognised page is an error, not empty data', () => {
    assert.throws(() => feed.toMetData('<html><body>Down for maintenance</body></html>'), /not recognised/);
});

test('wind statistics units are worked out from the all-time record', () => {
    const f = (value, when) => feed.windStatsFactor({ value, when });
    assert.equal(f(49.6, '17/09/24').factor, 1);
    assert.ok(Math.abs(f(96.4, '17/09/24').factor - 1 / 1.94384) < 1e-9);
    assert.equal(f(60, '17/09/24').factor, null, 'same date, unexplained value: leave out');
    assert.equal(f(52.0, '03/02/27').factor, 1, 'plausible new record');
    assert.ok(f(101.1, '03/02/27').factor < 1, 'implausible new record is converted');
    assert.equal(f(200, '03/02/27').factor, null);
    assert.equal(f(null, '').factor, null);
});

test('WeatherLink rain total is used only when fresh and in mm', () => {
    const now = Date.UTC(2026, 11, 18, 19, 0);
    const ok = { rainUnits: 'mm', lastReceived: now - 60e3, seasonalRain: '1228.6' };
    assert.equal(feed.weatherLinkRain(JSON.stringify(ok), now), 1228.6);
    assert.throws(() => feed.weatherLinkRain(JSON.stringify({ ...ok, lastReceived: now - 3600e3 }), now), /stale/);
    assert.throws(() => feed.weatherLinkRain(JSON.stringify({ ...ok, rainUnits: 'in' }), now), /units/);
});

test('old file URLs map to builders, others do not', () => {
    assert.equal(feed.legacyBuilder('http://weather.nsac.co.nz/NEmetData.txt'), 'metdata');
    assert.equal(feed.legacyBuilder('https://weather.nsac.co.nz/awibexport.txt?t=1'), 'notice');
    assert.equal(feed.legacyBuilder('http://weather.nsac.co.nz/cams/CamInfo.txt'), 'caminfo');
    assert.equal(feed.legacyBuilder('http://weather.nsac.co.nz/cams/east/thumbnail'), null);
});

test('WeatherLink fallback gives a reading in the old feed format', () => {
    const json = fs.readFileSync(path.join(__dirname, 'fixtures/weatherlink-2026-12-25.json'), 'utf8');
    const d = JSON.parse(json);
    const now = d.lastReceived + 60e3;
    const out = feed.toMetDataFromWeatherLink(json, now);
    // 1798176260000 is 18:24:20 NZDT on 25 Dec 2026.
    assert.deepEqual([out.currYYYY, out.currMM, out.currDD, out.currhh, out.currmm, out.currss], ['2026', '12', '25', '18', '24', '20']);
    assert.equal(out.source, 'weatherlink');
    assert.equal(out.mbsystemtimezone, 'Pacific/Auckland');
    assert.equal(out.wind0avgwind, Number(d.wind));
    assert.equal(out.wind0dir, d.windDirection);
    assert.equal(out.th0temp, Number(d.temperature));
    assert.equal(out.thb0seapress, Number(d.barometer));
    assert.ok(out.thb0press < out.thb0seapress - 6 && out.thb0press > out.thb0seapress - 9, 'station pressure at 65 m');
    assert.ok(out.th0dew < out.th0temp);
    assert.equal(out.rain0total, Number(d.seasonalRain));
    assert.match(out.tempdmt, /^202612\d{6}$/);
    assert.equal(out.wind0windmax10, undefined, 'no 10 minute gust to give');
    assert.throws(() => feed.toMetDataFromWeatherLink(json, d.lastReceived + 3600e3), /stale/);
    assert.throws(() => feed.toMetDataFromWeatherLink(JSON.stringify({ ...d, windUnits: 'mph' }), now), /units/);
});

test('dew point matches the Magnus formula', () => {
    assert.equal(feed.dewPoint(20, 50), 9.3);
    assert.equal(feed.dewPoint(24, 54), 14.1);
});

test('club reading age is measured on the NZ clock', () => {
    const now = Date.UTC(2026, 11, 25, 5, 30); // 18:30 NZDT
    const at = (hh, mm, DD = '25') => feed.readingAge({ currYYYY: '2026', currMM: '12', currDD: DD, currhh: hh, currmm: mm, currss: '00' }, now);
    assert.equal(at('18', '25'), 5 * 60e3);
    assert.equal(at('14', '20', '23'), (2 * 24 * 60 + 4 * 60 + 10) * 60e3);
});
