const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '16kb' }));

const SEASON_TWO_START = new Date('2026-11-30T00:00:00+05:30');
const SEASON_TIME_ZONE = 'Asia/Kolkata';
const SEASON_TWO_KEY = 'season-2';

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    nameKey: { type: String, required: true, unique: true, index: true },
    totalSeconds: { type: Number, default: 0 },
    season1Seconds: { type: Number, default: null },
    season2Seconds: { type: Number, default: 0 },
    focusByDay: { type: Map, of: Number, default: () => new Map() },
    lastTickAt: { type: Date, default: null },
    recentTickIds: { type: [String], default: [] }
  },
  { timestamps: true }
);

const seasonSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true, index: true },
  startsAt: { type: Date, required: true },
  activatedAt: { type: Date, required: true },
  ready: { type: Boolean, default: false },
  champions: [{ userId: String, name: String, totalSeconds: Number, rank: Number }]
}, { timestamps: true });

const User = mongoose.model('User', userSchema);
const Season = mongoose.model('Season', seasonSchema);

function currentSeasonNumber(now = new Date()) {
  return now >= SEASON_TWO_START ? 2 : 1;
}

function dateKeyInSeasonZone(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: SEASON_TIME_ZONE,
    year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function seasonSeconds(user, seasonNumber) {
  if (seasonNumber === 2) return Number(user.season2Seconds) || 0;
  return user.season1Seconds == null
    ? (Number(user.totalSeconds) || 0)
    : (Number(user.season1Seconds) || 0);
}

function toUser(user) {
  const number = currentSeasonNumber();
  return {
    userId: String(user._id),
    name: user.name,
    totalSeconds: Number(user.totalSeconds) || 0,
    allTimeSeconds: Number(user.totalSeconds) || 0,
    seasonNumber: number,
    seasonSeconds: seasonSeconds(user, number)
  };
}

let activationPromise = null;
async function ensureSeasonTwoActivated(now = new Date()) {
  if (now < SEASON_TWO_START) return null;
  if (activationPromise) return activationPromise;

  activationPromise = (async () => {
    let season = await Season.findOne({ key: SEASON_TWO_KEY }).lean();
    if (!season) {
      const leaders = await User.find({}, { name: 1, totalSeconds: 1, createdAt: 1 })
        .sort({ totalSeconds: -1, createdAt: 1 })
        .limit(2)
        .lean();
      const champions = leaders.map((user, index) => ({
        userId: String(user._id),
        name: user.name,
        totalSeconds: Number(user.totalSeconds) || 0,
        rank: index + 1
      }));
      try {
        season = await Season.create({
          key: SEASON_TWO_KEY,
          startsAt: SEASON_TWO_START,
          activatedAt: now,
          ready: false,
          champions
        });
        season = season.toObject();
      } catch (error) {
        if (!error || error.code !== 11000) throw error;
        season = await Season.findOne({ key: SEASON_TWO_KEY }).lean();
      }
    }

    // Finish a partially completed rollover safely if the process restarted midway.
    if (season && !season.ready) {
      await User.updateMany(
        { $or: [{ season1Seconds: null }, { season1Seconds: { $exists: false } }] },
        [{ $set: {
          season1Seconds: { $ifNull: ['$season1Seconds', '$totalSeconds'] },
          season2Seconds: { $ifNull: ['$season2Seconds', 0] }
        } }]
      );
      season = await Season.findOneAndUpdate(
        { key: SEASON_TWO_KEY, ready: false },
        { $set: { ready: true } },
        { new: true }
      ).lean() || await Season.findOne({ key: SEASON_TWO_KEY }).lean();
    }
    return season;
  })().finally(() => { activationPromise = null; });

  return activationPromise;
}

function scheduleSeasonTwoActivation() {
  const delay = SEASON_TWO_START.getTime() - Date.now();
  if (delay <= 0) {
    ensureSeasonTwoActivated().catch((error) => console.error('Season rollover failed', error));
    return;
  }
  setTimeout(() => {
    ensureSeasonTwoActivated().catch((error) => console.error('Season rollover failed', error));
  }, Math.min(delay, 2147480000));
}

// Claim/join by name. Reuses an existing normalized name so a user can resume on another device.
app.post('/join', async (req, res) => {
  try {
    const name = String((req.body && req.body.name) || '').trim();
    if (!name) return res.status(400).json({ error: 'Name is required' });
    if (name.length > 24) return res.status(400).json({ error: 'Name too long' });

    const user = await User.findOne({ nameKey: name.toLowerCase() });
    if (!user) {
      return res.status(503).json({ error: 'Database temporarily unavailable. Please try again later.' });
    }
    res.json(toUser(user));
  } catch (error) {
    if (error && error.code === 11000) return res.status(409).json({ error: 'Name already taken' });
    res.status(500).json({ error: 'Server error' });
  }
});

// Current leaderboard switches to Season 2 at the configured IST instant; all-time totals remain intact.
app.get('/leaderboard', async (req, res) => {
  try {
    const now = new Date();
    const number = currentSeasonNumber(now);
    const season = number === 2 ? await ensureSeasonTwoActivated(now) : null;
    const projection = {
      name: 1, totalSeconds: 1, season1Seconds: 1, season2Seconds: 1, createdAt: 1
    };
    const users = await User.find({}, projection).sort({ createdAt: 1 }).limit(500).lean();
    users.sort((a, b) => seasonSeconds(b, number) - seasonSeconds(a, number) ||
      new Date(a.createdAt || 0) - new Date(b.createdAt || 0));

    const selected = users.slice(0, 50);
    const rankById = new Map(users.map((user, index) => [String(user._id), index + 1]));
    const selectedIds = new Set(selected.map((user) => String(user._id)));
    const champions = season && season.ready ? (season.champions || []) : [];
    const missingChampionIds = champions.map((champion) => String(champion.userId))
      .filter((userId) => !selectedIds.has(userId));
    if (missingChampionIds.length) {
      const extraChampions = await User.find({ _id: { $in: missingChampionIds } }, projection).lean();
      const scoreField = number === 2 ? 'season2Seconds' : 'season1Seconds';
      for (const champion of extraChampions) {
        const id = String(champion._id);
        const score = seasonSeconds(champion, number);
        const tieScore = score === 0 ? { $in: [0, null] } : score;
        const earlierRankCount = await User.countDocuments({ $or: [
          { [scoreField]: { $gt: score } },
          { [scoreField]: tieScore, createdAt: { $lt: new Date(champion.createdAt || 0) } }
        ] });
        rankById.set(id, earlierRankCount + 1);
        selected.push(champion);
        selectedIds.add(id);
      }
    }
    selected.sort((a, b) => seasonSeconds(b, number) - seasonSeconds(a, number) ||
      new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
    const championRankById = new Map(champions.map((champion) => [String(champion.userId), champion.rank]));

    res.json(selected.map((user) => ({
      userId: String(user._id),
      name: user.name,
      totalSeconds: seasonSeconds(user, number),
      seasonSeconds: seasonSeconds(user, number),
      allTimeSeconds: Number(user.totalSeconds) || 0,
      seasonOneSeconds: user.season1Seconds == null
        ? (number === 1 ? seasonSeconds(user, 1) : 0)
        : (Number(user.season1Seconds) || 0),
      seasonNumber: number,
      seasonRank: rankById.get(String(user._id)) || null,
      seasonOneBadgeRank: championRankById.get(String(user._id)) || null
    })));
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/season', async (req, res) => {
  try {
    const now = new Date();
    const number = currentSeasonNumber(now);
    const season = number === 2 ? await ensureSeasonTwoActivated(now) : null;
    res.json({
      seasonNumber: number,
      name: `Season ${number}`,
      timeZone: SEASON_TIME_ZONE,
      seasonTwoStartsAt: SEASON_TWO_START.toISOString(),
      seasonTwoStarted: number === 2,
      champions: season && season.ready ? season.champions : []
    });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

// Merge a legacy device total with $max; never reduce an existing database total.
app.post('/sync', async (req, res) => {
  try {
    const userId = String((req.body && req.body.userId) || '');
    const rawSeconds = Number(req.body && req.body.totalSeconds);
    if (!mongoose.isValidObjectId(userId)) return res.status(400).json({ error: 'Invalid userId' });
    if (!Number.isSafeInteger(rawSeconds) || rawSeconds < 0 || rawSeconds > 2147483647) {
      return res.status(400).json({ error: 'Invalid totalSeconds' });
    }

    const now = new Date();
    await ensureSeasonTwoActivated(now);
    const current = await User.findById(userId).select('totalSeconds').lean();
    if (!current) return res.status(404).json({ error: 'User not found' });
    const syncUpdate = { $max: { totalSeconds: rawSeconds } };
    if (now < SEASON_TWO_START) {
      syncUpdate.$max.season1Seconds = Math.max(rawSeconds, Number(current.totalSeconds) || 0);
    }
    const user = await User.findByIdAndUpdate(
      userId,
      syncUpdate,
      { new: true, runValidators: true }
    );
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json(toUser(user));
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

// Accept idempotent 1-60 second batches. New clients send a persisted tickId every 10 seconds.
// Older clients without a tickId keep the legacy 20-second duplicate guard.
app.post('/tick', async (req, res) => {
  try {
    const userId = String((req.body && req.body.userId) || '');
    let seconds = Number(req.body && req.body.seconds);
    if (!Number.isFinite(seconds)) seconds = 10;
    seconds = Math.max(1, Math.min(60, Math.round(seconds)));
    const tickId = String((req.body && req.body.tickId) || '').slice(0, 100);

    if (!mongoose.isValidObjectId(userId)) return res.status(400).json({ error: 'Invalid userId' });
    if (req.body && req.body.tickId != null && !tickId) return res.status(400).json({ error: 'Invalid tickId' });

    const now = new Date();
    const number = currentSeasonNumber(now);
    if (number === 2) await ensureSeasonTwoActivated(now);
    const dayKey = dateKeyInSeasonZone(now);
    // Initialize legacy Season 1 totals before the first season-scoped increment.
    // This runs per document atomically; concurrent callers cannot overwrite an initialized value.
    if (number === 1) {
      await User.updateMany(
        { _id: userId, $or: [{ season1Seconds: null }, { season1Seconds: { $exists: false } }] },
        [{ $set: { season1Seconds: { $ifNull: ['$season1Seconds', '$totalSeconds'] } } }]
      );
    }
    const tickCutoff = new Date(now.getTime() - 20000);
    const filter = { _id: userId };
    if (tickId) {
      filter.recentTickIds = { $ne: tickId };
    } else {
      filter.$or = [{ lastTickAt: null }, { lastTickAt: { $lte: tickCutoff } }];
    }
    const increments = {
      totalSeconds: seconds,
      [`focusByDay.${dayKey}`]: seconds,
      [number === 2 ? 'season2Seconds' : 'season1Seconds']: seconds
    };
    const update = { $inc: increments, $set: { lastTickAt: now } };
    if (tickId) update.$push = { recentTickIds: { $each: [tickId], $slice: -5000 } };

    const user = await User.findOneAndUpdate(filter, update, { new: true, runValidators: true });
    if (user) {
      return res.json({
        userId: String(user._id),
        totalSeconds: Number(user.totalSeconds) || 0,
        allTimeSeconds: Number(user.totalSeconds) || 0,
        seasonNumber: number,
        seasonSeconds: seasonSeconds(user, number),
        dailySeconds: Number(user.focusByDay && user.focusByDay.get(dayKey)) || 0
      });
    }

    const current = await User.findById(userId).lean();
    if (!current) return res.status(404).json({ error: 'User not found' });
    const duplicate = !!(tickId && (current.recentTickIds || []).includes(tickId));
    res.json({
      userId: String(current._id),
      totalSeconds: Number(current.totalSeconds) || 0,
      allTimeSeconds: Number(current.totalSeconds) || 0,
      seasonNumber: number,
      seasonSeconds: seasonSeconds(current, number),
      ignored: !duplicate,
      duplicate
    });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

function normalizeDailyMap(value) {
  if (value instanceof Map) return Array.from(value.entries());
  if (value && typeof value === 'object') return Object.entries(value);
  return [];
}

function weekdayForDateKey(key) {
  const date = new Date(`${key}T12:00:00.000Z`);
  return new Intl.DateTimeFormat('en-US', { timeZone: SEASON_TIME_ZONE, weekday: 'long' }).format(date);
}

function addDaysToKey(key, count) {
  const [year, month, day] = key.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + count));
  return date.toISOString().slice(0, 10);
}

app.get('/stats/:userId', async (req, res) => {
  try {
    const userId = String(req.params.userId || '');
    if (!mongoose.isValidObjectId(userId)) return res.status(400).json({ error: 'Invalid userId' });
    const now = new Date();
    const number = currentSeasonNumber(now);
    const season = number === 2 ? await ensureSeasonTwoActivated(now) : null;
    const user = await User.findById(userId).lean();
    if (!user) return res.status(404).json({ error: 'User not found' });

    const daily = normalizeDailyMap(user.focusByDay)
      .map(([date, seconds]) => ({ date, seconds: Number(seconds) || 0, weekday: weekdayForDateKey(date) }))
      .filter((entry) => /^\d{4}-\d{2}-\d{2}$/.test(entry.date) && entry.seconds > 0)
      .sort((a, b) => a.date.localeCompare(b.date));
    const weekdayTotals = Object.fromEntries(
      ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((day) => [day, 0])
    );
    const weekdayCounts = Object.fromEntries(Object.keys(weekdayTotals).map((day) => [day, 0]));
    for (const entry of daily) {
      weekdayTotals[entry.weekday] += entry.seconds;
      weekdayCounts[entry.weekday] += 1;
    }
    const observedWeekdays = Object.keys(weekdayTotals).filter((day) => weekdayCounts[day] > 0);
    const mostStudiedWeekday = observedWeekdays.length
      ? observedWeekdays.reduce((best, day) => weekdayTotals[day] > weekdayTotals[best] ? day : best)
      : null;
    const leastStudiedWeekday = observedWeekdays.length
      ? observedWeekdays.reduce((least, day) => weekdayTotals[day] < weekdayTotals[least] ? day : least)
      : null;
    const bestDay = daily.length ? daily.reduce((best, entry) => entry.seconds > best.seconds ? entry : best) : null;
    const leastActiveDay = daily.length ? daily.reduce((least, entry) => entry.seconds < least.seconds ? entry : least) : null;

    let currentStreakDays = 0;
    const activeDates = new Set(daily.map((entry) => entry.date));
    let cursor = dateKeyInSeasonZone(now);
    if (!activeDates.has(cursor)) cursor = addDaysToKey(cursor, -1);
    while (activeDates.has(cursor)) {
      currentStreakDays += 1;
      cursor = addDaysToKey(cursor, -1);
    }

    const allUsers = await User.find({}, { totalSeconds: 1, season1Seconds: 1, season2Seconds: 1 }).lean();
    const mySeasonSeconds = seasonSeconds(user, number);
    const ahead = allUsers.filter((other) => seasonSeconds(other, number) > mySeasonSeconds).length;
    const champion = season && season.champions
      ? season.champions.find((entry) => String(entry.userId) === String(user._id))
      : null;
    const trackedSeconds = daily.reduce((sum, entry) => sum + entry.seconds, 0);

    res.json({
      userId: String(user._id),
      name: user.name,
      allTimeSeconds: Number(user.totalSeconds) || 0,
      seasonNumber: number,
      seasonSeconds: mySeasonSeconds,
      rank: ahead + 1,
      memberCount: allUsers.length,
      seasonOneBadgeRank: champion ? champion.rank : null,
      dailyTrackingAvailable: daily.length > 0,
      trackedFrom: daily.length ? daily[0].date : null,
      trackedDays: daily.length,
      totalTrackedSeconds: trackedSeconds,
      averagePerTrackedDay: daily.length ? Math.round(trackedSeconds / daily.length) : 0,
      bestDay: bestDay ? { date: bestDay.date, seconds: bestDay.seconds, weekday: bestDay.weekday } : null,
      leastActiveDay: leastActiveDay ? { date: leastActiveDay.date, seconds: leastActiveDay.seconds, weekday: leastActiveDay.weekday } : null,
      mostStudiedWeekday,
      leastStudiedWeekday,
      weekdayTotals,
      currentStreakDays,
      recentDays: daily.slice(-14),
      recapNote: daily.length
        ? 'Daily recap covers focus time recorded after daily tracking was enabled. Earlier totals have no recoverable day-by-day history.'
        : 'Daily recap begins when the updated timer is deployed. Earlier totals have no recoverable day-by-day history.'
    });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/', (req, res) => res.send('Meridian leaderboard API is running'));

const port = process.env.PORT || 3000;
const uri = process.env.MONGODB_URI;
if (!uri) {
  console.error('Missing MONGODB_URI environment variable');
  process.exit(1);
}

mongoose
  .connect(uri)
  .then(() => app.listen(port, () => {
    console.log('Listening on port ' + port);
    scheduleSeasonTwoActivation();
  }))
  .catch((error) => {
    console.error('MongoDB connection failed', error);
    process.exit(1);
  });
