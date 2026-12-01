const path = require('path');

const moment = require('moment');

const {getEnv} = require('./utils');

async function backfill(calculateDay) {
    const from = moment(getEnv('FROM_DATE'), 'YYYY-MM-DD', true);
    const to = moment(getEnv('TO_DATE'), 'YYYY-MM-DD', true);

    if (!from.isValid()) {
        throw new Error('FROM_DATE must be a valid date in YYYY-MM-DD format');
    }

    if (!to.isValid()) {
        throw new Error('TO_DATE must be a valid date in YYYY-MM-DD format');
    }

    if (from.isAfter(to) || !to.isBefore(moment(), 'day')) {
        throw new Error('Expected a range of completed days with start <= end');
    }

    for (const day = from; day.isSameOrBefore(to); day.add(1, 'day')) {
        console.log(`Backfill: ${day.format('YYYY-MM-DD')}`);
        await calculateDay(day.clone());
    }
}

if (require.main === module) {
    require('dotenv').config({path: path.resolve(__dirname, '../.env')});
    const {calculateUptimeForDate} = require('./job');
    const {insertMissingUptimeData} = require('./clickhouse');

    backfill(async (day) => {
        const rows = await calculateUptimeForDate(day);
        await insertMissingUptimeData(day, rows);
    }).catch((error) => {
        console.error('Backfill failed:', error.message);
        process.exitCode = 1;
    });
}

module.exports = {backfill};
