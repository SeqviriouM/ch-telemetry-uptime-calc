const {createClient} = require('@clickhouse/client');

const {getEnv, sleep} = require('./utils');

const CH_HOST = getEnv('CH_HOST');
const CH_USER = getEnv('CH_USER');
const CH_PASSWORD = getEnv('CH_PASSWORD');
const CH_DATABASE = getEnv('CH_DATABASE');
const CH_TABLE = getEnv('CH_TABLE');

const BATCH_SIZE = 1000;

function createClickhouseClient() {
    return createClient({
        url: `https://shard1.${CH_HOST}:8443`,
        username: CH_USER,
        password: CH_PASSWORD,
        database: CH_DATABASE,
    });
}

async function* streamTelemetryBatches(targetDate, timestampColumn = 'timestamp') {
    const clickhouse = createClickhouseClient();
    const date = targetDate.format('YYYY-MM-DD');

    try {
        const query = `
            SELECT service, action, responseStatus, timestamp
            FROM ${CH_DATABASE}.${CH_TABLE}
            WHERE toDate(${timestampColumn}) = {date:Date}
            ORDER BY service, action
        `;

        const resultSet = await clickhouse.query({
            query,
            query_params: {date},
            format: 'JSONEachRow',
        });

        yield* resultSet.stream();
    } finally {
        await clickhouse.close();
    }
}

async function getMissingUptimeData(clickhouse, date, uptimeData) {
    const key = ({service, action}) => JSON.stringify([service, action]);
    const missing = new Map(uptimeData.map((row) => [key(row), row]));

    if (missing.size !== uptimeData.length) {
        throw new Error(`Duplicate service/action in calculated uptime for ${date}`);
    }

    const result = await clickhouse.query({
        query: `SELECT service, action, uptimePercentage, totalMinutes, downMinutes
                FROM ${CH_DATABASE}.uptimeStats WHERE timestamp = {date:Date}`,
        query_params: {date},
        format: 'JSONEachRow',
    });

    const storedRows = await result.json();
    if (uptimeData.length === 0 && storedRows.length > 0) {
        throw new Error(
            `No telemetry for ${date}, but ${storedRows.length} uptime rows are already stored`,
        );
    }

    for (const stored of storedRows) {
        const id = key(stored);
        const expected = missing.get(id);
        if (
            !expected ||
            !Number.isFinite(stored.uptimePercentage) ||
            Math.abs(expected.uptimePercentage - stored.uptimePercentage) > 1e-9 ||
            expected.totalMinutes !== stored.totalMinutes ||
            expected.downMinutes !== stored.downMinutes
        ) {
            throw new Error(`Existing uptime data conflicts with calculation for ${date}: ${id}`);
        }
        missing.delete(id);
    }
    return Array.from(missing.values());
}

async function insertMissingUptimeData(targetDate, uptimeData, maxAttempts = 1) {
    const date = targetDate.format('YYYY-MM-DD');
    const clickhouse = createClickhouseClient();
    try {
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            const missing = await getMissingUptimeData(clickhouse, date, uptimeData);
            console.log(`${date}: ${missing.length} of ${uptimeData.length} rows to insert`);
            try {
                for (let i = 0; i < missing.length; i += BATCH_SIZE) {
                    const values = missing.slice(i, i + BATCH_SIZE).map((row) => ({
                        ...row,
                        timestamp: date,
                    }));
                    await clickhouse.insert({
                        table: `${CH_DATABASE}.uptimeStats`,
                        values,
                        format: 'JSONEachRow',
                    });
                    if (i + BATCH_SIZE < missing.length) {
                        await sleep(1000);
                    }
                }
                return;
            } catch (error) {
                if (attempt === maxAttempts) {
                    throw error;
                }
                console.error(`Write failed for ${date}, rechecking stored rows:`, error.message);
                await sleep(attempt * 2000);
            }
        }
    } finally {
        await clickhouse.close();
    }
}

module.exports = {
    streamTelemetryBatches,
    insertMissingUptimeData,
};
