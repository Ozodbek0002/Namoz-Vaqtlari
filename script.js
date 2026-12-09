(() => {
    'use strict';

    // Exact Uzbekistan regional coordinates; timezone is Asia/Tashkent (UTC+5) across the country.
    const REGIONS = {
        Andijon: { lat: 40.7821, lon: 72.3442 },
        Buxoro: { lat: 39.7747, lon: 64.4286 },
        "Farg'ona": { lat: 40.3864, lon: 71.7864 },
        Jizzax: { lat: 40.1158, lon: 67.8422 },
        Namangan: { lat: 40.9983, lon: 71.6726 },
        Navoiy: { lat: 40.0844, lon: 65.3792 },
        Qashqadaryo: { lat: 38.8606, lon: 65.7891 },
        "Qoraqalpog'iston": { lat: 42.4619, lon: 59.6166 },
        Samarqand: { lat: 39.6542, lon: 66.9597 },
        Sirdaryo: { lat: 40.4897, lon: 68.7842 },
        Surxondaryo: { lat: 37.2242, lon: 67.2783 },
        Toshkent: { lat: 41.2995, lon: 69.2401 },
        Xorazm: { lat: 41.5500, lon: 60.6333 }
    };

    const PRAYERS = [
        { key: 'fajr', label: 'Tong', elId: 'time-fajr' },
        { key: 'sunrise', label: 'Quyosh', elId: 'time-sunrise' },
        { key: 'dhuhr', label: 'Peshin', elId: 'time-dhuhr' },
        { key: 'asr', label: 'Asr', elId: 'time-asr' },
        { key: 'maghrib', label: 'Shom', elId: 'time-maghrib' },
        { key: 'isha', label: 'Xufton', elId: 'time-isha' }
    ];

    const HIJRI_MONTHS_UZ = [
        '', 'Muharram', 'Safar', 'Rabiul-avval', 'Rabiul-oxir',
        'Jumodul-avval', 'Jumodul-oxir', 'Rajab', "Sha'bon",
        'Ramazon', 'Shavvol', "Zulqa'da", 'Zulhijja'
    ];

    const WEEKDAYS_UZ = [
        'Yakshanba', 'Dushanba', 'Seshanba', 'Chorshanba',
        'Payshanba', 'Juma', 'Shanba'
    ];

    const DEFAULT_REGION = 'Xorazm';
    const CACHE_PREFIX = 'namoz_cal_v2_';
    const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
    const API_TIMEOUT_MS = 6500;

    // AlAdhan free CORS API (method=14: Fajr 16deg / Isha 15deg, school=1: Hanafi Asr, tune: Uzbekistan ihtiyat)
    const ALADHAN_BASE = 'https://api.aladhan.com/v1/calendar';

    const dom = {
        all: document.querySelector('.all'),
        select: document.getElementById('region-select'),
        regionDisplay: document.getElementById('region-display'),
        hijriDisplay: document.getElementById('hijri-display'),
        dateDisplay: document.getElementById('date-display'),
        hourDisplay: document.getElementById('hour'),
        nextPrayerText: document.getElementById('next-prayer-text'),
        countdownBadge: document.getElementById('countdown-badge'),
        weekToggle: document.getElementById('week-toggle'),
        weekWrapper: document.getElementById('week-wrapper'),
        weekBody: document.getElementById('week-body'),
        statusNote: document.getElementById('status-note'),
        cards: Array.from(document.querySelectorAll('.cards'))
    };

    const memoryCache = new Map();
    let activeAbort = null;
    let currentTodayData = null;
    let currentTomorrowData = null;
    let lastDayKey = '';
    let lastClockSec = -1;
    let lastLoadWasOffline = false;

    function pad2(n) {
        return String(n).padStart(2, '0');
    }

    // Current wall clock in Uzbekistan (UTC+5, no DST)
    function getUzbNow() {
        const now = new Date();
        const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
        return new Date(utcMs + 5 * 3600000);
    }

    function toDateKey(d) {
        return `${pad2(d.getDate())}-${pad2(d.getMonth() + 1)}-${d.getFullYear()}`;
    }

    function toDisplayDate(d) {
        return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${d.getFullYear()}`;
    }

    function cleanTime(raw) {
        return String(raw || '--:--').slice(0, 5);
    }

    function parseMinutes(hhmm) {
        if (!hhmm || !hhmm.includes(':')) return null;
        const [h, m] = hhmm.split(':').map(Number);
        if (Number.isNaN(h) || Number.isNaN(m)) return null;
        return h * 60 + m;
    }

    function getCacheKey(region, year, month) {
        return `${CACHE_PREFIX}${region}_${year}-${pad2(month)}`;
    }

    function readMonthCache(region, year, month) {
        const key = getCacheKey(region, year, month);
        if (memoryCache.has(key)) return memoryCache.get(key);
        try {
            const raw = localStorage.getItem(key);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            memoryCache.set(key, parsed);
            return parsed;
        } catch {
            return null;
        }
    }

    function writeMonthCache(region, year, month, days) {
        const key = getCacheKey(region, year, month);
        const payload = { savedAt: Date.now(), days };
        memoryCache.set(key, payload);
        try {
            localStorage.setItem(key, JSON.stringify(payload));
        } catch {
            // Ignore storage quota errors
        }
    }

    function normalizeAladhanMonth(apiDays) {
        return apiDays.map((item) => {
            const t = item.timings || {};
            const g = item.date?.gregorian || {};
            const h = item.date?.hijri || {};
            return {
                dateKey: g.date || '',
                hijriDay: Number(h.day) || '',
                hijriMonth: Number(h.month?.number) || 0,
                hijriYear: h.year || '',
                times: {
                    fajr: cleanTime(t.Fajr),
                    sunrise: cleanTime(t.Sunrise),
                    dhuhr: cleanTime(t.Dhuhr),
                    asr: cleanTime(t.Asr),
                    maghrib: cleanTime(t.Maghrib),
                    isha: cleanTime(t.Isha)
                }
            };
        });
    }

    async function fetchMonthFromApi(region, year, month, signal) {
        const coords = REGIONS[region];
        const url = `${ALADHAN_BASE}/${year}/${month}?latitude=${coords.lat}&longitude=${coords.lon}&method=14&school=1&tune=0,2,0,0,0,4,0,3,0&timezonestring=Asia/Tashkent`;

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
        const onParentAbort = () => controller.abort();
        if (signal) {
            if (signal.aborted) {
                clearTimeout(timer);
                throw new DOMException('Aborted', 'AbortError');
            }
            signal.addEventListener('abort', onParentAbort, { once: true });
        }

        try {
            const res = await fetch(url, { signal: controller.signal });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const json = await res.json();
            if (json.code !== 200 || !Array.isArray(json.data)) {
                throw new Error('Invalid API payload');
            }
            const normalized = normalizeAladhanMonth(json.data);
            writeMonthCache(region, year, month, normalized);
            return normalized;
        } finally {
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onParentAbort);
        }
    }

    // Pure-JS astronomical fallback (Hanafi Asr, 16° Fajr / 15° Isha + Uzbekistan ihtiyat) when offline
    function computeAstronomicalDay(dateObj, lat, lon) {
        const rad = Math.PI / 180;
        const deg = 180 / Math.PI;
        const y = dateObj.getFullYear();
        const m = dateObj.getMonth() + 1;
        const d = dateObj.getDate();

        // Days since J2000.0, taken at Uzbekistan local noon (07:00 UTC) of the given date
        const n = (Date.UTC(y, m - 1, d, 7) - Date.UTC(2000, 0, 1, 12)) / 86400000;
        const norm360 = (degVal) => ((degVal % 360) + 360) % 360;
        const g = norm360(357.529 + 0.98560028 * n);
        const q = norm360(280.459 + 0.98564736 * n);
        const l = norm360(q + 1.915 * Math.sin(g * rad) + 0.020 * Math.sin(2 * g * rad));
        const e = 23.439 - 0.00000036 * n;
        const ra = ((Math.atan2(Math.cos(e * rad) * Math.sin(l * rad), Math.cos(l * rad)) * deg / 15) + 24) % 24;
        const decl = Math.asin(Math.sin(e * rad) * Math.sin(l * rad)) * deg;
        let eqTime = q / 15 - ra;
        if (eqTime > 12) eqTime -= 24;
        if (eqTime < -12) eqTime += 24;
        const noon = 12 + 5 - lon / 15 - eqTime;

        const hourAngle = (angle) => {
            const cosH = (-Math.sin(angle * rad) - Math.sin(lat * rad) * Math.sin(decl * rad))
                / (Math.cos(lat * rad) * Math.cos(decl * rad));
            return Math.acos(Math.max(-1, Math.min(1, cosH))) * deg / 15;
        };

        const asrShadow = 2 + Math.tan(Math.abs(lat - decl) * rad);
        const asrAngle = -Math.atan(1 / asrShadow) * deg;

        const fmt = (hrs, offsetMin = 0) => {
            const totalMin = Math.round(hrs * 60) + offsetMin;
            const hh = ((Math.floor(totalMin / 60) % 24) + 24) % 24;
            const mm = ((totalMin % 60) + 60) % 60;
            return `${pad2(hh)}:${pad2(mm)}`;
        };

        return {
            dateKey: toDateKey(dateObj),
            hijriDay: '',
            hijriMonth: 0,
            hijriYear: '',
            times: {
                fajr: fmt(noon - hourAngle(16), 2),
                sunrise: fmt(noon - hourAngle(0.833)),
                dhuhr: fmt(noon),
                asr: fmt(noon + hourAngle(asrAngle)),
                maghrib: fmt(noon + hourAngle(0.833), 4),
                isha: fmt(noon + hourAngle(15), 3)
            }
        };
    }

    function computeFallbackMonth(region, year, month) {
        const { lat, lon } = REGIONS[region];
        const totalDays = new Date(year, month, 0).getDate();
        const days = [];
        for (let day = 1; day <= totalDays; day++) {
            days.push(computeAstronomicalDay(new Date(year, month - 1, day), lat, lon));
        }
        return days;
    }

    async function getMonthDays(region, year, month, signal) {
        const cached = readMonthCache(region, year, month);
        const isFresh = cached && (Date.now() - cached.savedAt) < CACHE_TTL_MS;
        if (isFresh) {
            return { days: cached.days, source: 'cache' };
        }
        try {
            const days = await fetchMonthFromApi(region, year, month, signal);
            return { days, source: 'api' };
        } catch (err) {
            if (err.name === 'AbortError') throw err;
            if (cached?.days?.length) {
                return { days: cached.days, source: 'stale-cache' };
            }
            return { days: computeFallbackMonth(region, year, month), source: 'offline' };
        }
    }

    function getCurrentWeekDates(uzbNow) {
        const base = new Date(uzbNow.getFullYear(), uzbNow.getMonth(), uzbNow.getDate());
        const jsDay = base.getDay(); // 0=Sun..6=Sat
        const mondayOffset = jsDay === 0 ? -6 : 1 - jsDay;
        const dates = [];
        for (let i = 0; i < 7; i++) {
            const d = new Date(base);
            d.setDate(base.getDate() + mondayOffset + i);
            dates.push(d);
        }
        return dates;
    }

    function renderDailyTimes(dayData, animate) {
        if (!dayData) return;
        PRAYERS.forEach(({ key, elId }) => {
            const el = document.getElementById(elId);
            const nextVal = dayData.times[key] || '--:--';
            if (el.textContent !== nextVal) {
                el.textContent = nextVal;
                if (animate) {
                    el.classList.remove('is-updated');
                    void el.offsetWidth;
                    el.classList.add('is-updated');
                }
            }
        });

        const hijri = dayData.hijriMonth && dayData.hijriDay
            ? { day: dayData.hijriDay, month: dayData.hijriMonth, year: dayData.hijriYear }
            : getIntlHijri(getUzbNow());
        dom.hijriDisplay.textContent = hijri
            ? `${hijri.day} ${HIJRI_MONTHS_UZ[hijri.month] || ''}, ${hijri.year}`
            : '—';
    }

    // Offline Hijri date from the browser's built-in Umm al-Qura calendar
    function getIntlHijri(dateObj) {
        try {
            const parts = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura', {
                day: 'numeric', month: 'numeric', year: 'numeric'
            }).formatToParts(dateObj);
            const get = (type) => parseInt(parts.find((p) => p.type === type)?.value, 10);
            const day = get('day');
            const month = get('month');
            const year = get('year');
            if (!day || !month || !year || month > 12) return null;
            return { day, month, year };
        } catch {
            return null;
        }
    }

    function renderWeeklyTable(dayMap, todayKey) {
        const uzbNow = getUzbNow();
        const weekDates = getCurrentWeekDates(uzbNow);
        const frag = document.createDocumentFragment();

        weekDates.forEach((d) => {
            const key = toDateKey(d);
            const entry = dayMap.get(key);
            if (!entry) return;

            const tr = document.createElement('tr');
            if (key === todayKey) tr.className = 'today';

            const cells = [
                WEEKDAYS_UZ[d.getDay()],
                toDisplayDate(d),
                entry.times.fajr,
                entry.times.sunrise,
                entry.times.dhuhr,
                entry.times.asr,
                entry.times.maghrib,
                entry.times.isha
            ];

            cells.forEach((text, idx) => {
                const td = document.createElement('td');
                if (idx === 1) td.className = 'col-date';
                td.textContent = text;
                tr.appendChild(td);
            });

            frag.appendChild(tr);
        });

        dom.weekBody.replaceChildren(frag);
    }

    function updateActivePrayerAndClock() {
        const uzbNow = getUzbNow();
        const secNow = uzbNow.getHours() * 3600 + uzbNow.getMinutes() * 60 + uzbNow.getSeconds();

        if (secNow !== lastClockSec) {
            lastClockSec = secNow;
            const dateStr = toDisplayDate(uzbNow);
            const timeStr = `${pad2(uzbNow.getHours())}:${pad2(uzbNow.getMinutes())}:${pad2(uzbNow.getSeconds())}`;
            if (dom.dateDisplay.textContent !== dateStr) dom.dateDisplay.textContent = dateStr;
            dom.hourDisplay.textContent = timeStr;
        }

        // Reload once when the date changes at midnight. lastDayKey is updated BEFORE
        // reloading, otherwise loadRegion -> updateActivePrayerAndClock would recurse
        // forever and the 1s interval would keep aborting the reload.
        const todayKey = toDateKey(uzbNow);
        if (lastDayKey !== todayKey) {
            const isNewDay = lastDayKey !== '';
            lastDayKey = todayKey;
            if (isNewDay) {
                loadRegion(dom.select.value, false);
                return;
            }
        }

        if (!currentTodayData) return;

        const nowMins = uzbNow.getHours() * 60 + uzbNow.getMinutes();
        let nextPrayer = null;
        let targetSec = 0;

        for (const p of PRAYERS) {
            const pMins = parseMinutes(currentTodayData.times[p.key]);
            if (pMins !== null && pMins * 60 > secNow) {
                nextPrayer = p;
                targetSec = pMins * 60 - secNow;
                break;
            }
        }

        // After Isha, next prayer is tomorrow's Tong (Fajr)
        if (!nextPrayer) {
            nextPrayer = PRAYERS[0];
            const fajrStr = currentTomorrowData?.times?.fajr || currentTodayData.times.fajr;
            const fajrMins = parseMinutes(fajrStr);
            if (fajrMins === null) return;
            targetSec = (24 * 3600 - secNow) + fajrMins * 60;
        }

        const remH = Math.floor(targetSec / 3600);
        const remM = Math.floor((targetSec % 3600) / 60);
        const remS = targetSec % 60;
        const ishaMins = parseMinutes(currentTodayData.times.isha);
        const timeText = nextPrayer === PRAYERS[0] && ishaMins !== null && nowMins >= ishaMins
            ? (currentTomorrowData?.times?.fajr || currentTodayData.times.fajr)
            : currentTodayData.times[nextPrayer.key];

        dom.nextPrayerText.textContent = `Keyingi namoz: ${nextPrayer.label} — ${timeText}`;
        dom.countdownBadge.textContent = `${pad2(remH)}:${pad2(remM)}:${pad2(remS)} qoldi`;

        dom.cards.forEach((card) => {
            card.classList.toggle('cards--active', card.dataset.prayer === nextPrayer.key);
        });
    }

    async function loadRegion(region, showSkeleton = true) {
        if (!REGIONS[region]) region = DEFAULT_REGION;
        if (activeAbort) activeAbort.abort();
        activeAbort = new AbortController();
        const { signal } = activeAbort;

        dom.regionDisplay.textContent = region;
        dom.select.value = region;
        try {
            localStorage.setItem('city', region);
        } catch {
            // Ignore storage errors
        }

        const uzbNow = getUzbNow();
        const todayKey = toDateKey(uzbNow);
        const tomorrowDate = new Date(uzbNow.getFullYear(), uzbNow.getMonth(), uzbNow.getDate() + 1);
        const tomorrowKey = toDateKey(tomorrowDate);

        const weekDates = getCurrentWeekDates(uzbNow);
        const neededMonths = new Map();
        [...weekDates, tomorrowDate].forEach((d) => {
            const y = d.getFullYear();
            const m = d.getMonth() + 1;
            neededMonths.set(`${y}-${m}`, { y, m });
        });

        const hasCachedCurrent = Boolean(readMonthCache(region, uzbNow.getFullYear(), uzbNow.getMonth() + 1));
        if (hasCachedCurrent) {
            // Instant Stale-While-Revalidate paint from localStorage before checking network
            const instantMap = new Map();
            neededMonths.forEach(({ y, m }) => {
                const c = readMonthCache(region, y, m);
                c?.days?.forEach((d) => instantMap.set(d.dateKey, d));
            });
            if (instantMap.has(todayKey)) {
                currentTodayData = instantMap.get(todayKey);
                currentTomorrowData = instantMap.get(tomorrowKey) || null;
                renderDailyTimes(currentTodayData, false);
                renderWeeklyTable(instantMap, todayKey);
                updateActivePrayerAndClock();
                dom.statusNote.textContent = "Manba: AlAdhan API (Hanafiy mazhabi bo'yicha)";
            }
        } else if (showSkeleton) {
            dom.all.classList.add('is-loading');
        }

        try {
            const results = await Promise.all(
                Array.from(neededMonths.values()).map(({ y, m }) => getMonthDays(region, y, m, signal))
            );

            if (signal.aborted) return;

            const dayMap = new Map();
            let usedOffline = false;
            results.forEach((res) => {
                if (res.source === 'offline') usedOffline = true;
                res.days.forEach((d) => dayMap.set(d.dateKey, d));
            });

            currentTodayData = dayMap.get(todayKey) || null;
            currentTomorrowData = dayMap.get(tomorrowKey) || null;

            renderDailyTimes(currentTodayData, true);
            renderWeeklyTable(dayMap, todayKey);
            updateActivePrayerAndClock();

            lastLoadWasOffline = usedOffline;
            dom.statusNote.textContent = usedOffline
                ? "Serverga ulanib bo'lmadi: vaqtlar qurilmada taxminiy hisoblandi."
                : "Manba: AlAdhan API (Hanafiy mazhabi bo'yicha)";
        } catch (err) {
            if (err.name === 'AbortError') return;
            dom.statusNote.textContent = "Ma'lumotlarni yuklashda xatolik yuz berdi.";
        } finally {
            if (!signal.aborted) {
                dom.all.classList.remove('is-loading');
            }
        }
    }

    function initRegions() {
        const frag = document.createDocumentFragment();
        Object.keys(REGIONS)
            .sort((a, b) => a.localeCompare(b))
            .forEach((name) => {
                const opt = document.createElement('option');
                opt.value = name;
                opt.textContent = name;
                frag.appendChild(opt);
            });
        dom.select.replaceChildren(frag);
    }

    function initEvents() {
        dom.select.addEventListener('change', (e) => {
            loadRegion(e.target.value, true);
        });

        dom.weekToggle.addEventListener('click', () => {
            const isOpen = dom.weekWrapper.classList.toggle('is-open');
            dom.weekToggle.setAttribute('aria-expanded', String(isOpen));
            dom.weekWrapper.setAttribute('aria-hidden', String(!isOpen));
            dom.weekToggle.textContent = isOpen
                ? 'Kunlik vaqtni ko‘rish'
                : 'Haftalik vaqtni ko‘rish';

            if (isOpen) {
                setTimeout(() => {
                    dom.weekWrapper.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                }, 120);
            }
        });

        // Replace the offline estimate with real API data once the connection returns
        window.addEventListener('online', () => {
            if (lastLoadWasOffline) loadRegion(dom.select.value, false);
        });
    }

    function init() {
        initRegions();
        initEvents();

        let savedCity = DEFAULT_REGION;
        try {
            const stored = localStorage.getItem('city');
            if (stored && REGIONS[stored]) savedCity = stored;
        } catch {
            // Ignore storage errors
        }

        // Remove legacy v1 cache keys cleanly
        try {
            localStorage.removeItem('data');
            localStorage.removeItem('dataWeek');
        } catch {
            // Ignore storage errors
        }

        updateActivePrayerAndClock();
        setInterval(updateActivePrayerAndClock, 1000);
        loadRegion(savedCity, true);
    }

    init();
})();
