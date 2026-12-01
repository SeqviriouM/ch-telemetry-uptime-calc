const assert = require('node:assert/strict');
const test = require('node:test');

const moment = require('moment');

const {backfill} = require('../src/backfill');

test.beforeEach((t) => {
    const originalEnv = process.env;
    process.env = {};
    t.after(() => {
        process.env = originalEnv;
    });
});

test('backfill includes both dates and stops at the first failed day', async () => {
    process.env.FROM_DATE = '2024-02-28';
    process.env.TO_DATE = '2024-03-01';
    const dates = [];
    const collect = async (day) => dates.push(day.format('YYYY-MM-DD'));
    await backfill(collect);
    assert.deepEqual(dates, ['2024-02-28', '2024-02-29', '2024-03-01']);

    dates.length = 0;
    await assert.rejects(
        backfill(async (day) => {
            await collect(day);
            throw new Error('read failed');
        }),
        /read failed/,
    );
    assert.deepEqual(dates, ['2024-02-28']);
});

test('rejects incomplete or invalid periods before processing a day', async () => {
    const today = moment().format('YYYY-MM-DD');
    for (const [from, to] of [
        ['2024-02-28', ''],
        ['2024-02-30', '2024-03-01'],
        [today, today],
        ['2024-03-01', '2024-02-29'],
    ]) {
        process.env.FROM_DATE = from;
        process.env.TO_DATE = to;
        await assert.rejects(backfill(assert.fail), /not defined|YYYY-MM-DD|completed days/);
    }
});

test('resuming a partially written day inserts only missing results', async (t) => {
    const client = require('@clickhouse/client');
    const stored = [];
    const day = moment('2024-02-29');
    const service = 'constructor';
    const action = 'read:v2';
    const telemetry = [{service, action, timestamp: '2024-02-29 12:00:00', responseStatus: 200}];
    const fakeClient = {
        query: async ({query, query_params: params}) => {
            assert.equal(params.date, '2024-02-29');
            if (query.includes('ORDER BY service, action')) {
                return {stream: () => [telemetry.map((record) => ({json: () => record}))]};
            }
            return {json: async () => stored};
        },
        insert: async ({values}) => {
            stored.push(...values);
            throw new Error('connection lost after write');
        },
        close: async () => {},
    };
    t.mock.getter(client, 'createClient', () => () => fakeClient);
    for (const name of ['CH_HOST', 'CH_USER', 'CH_PASSWORD', 'CH_DATABASE', 'CH_TABLE']) {
        process.env[name] = 'test';
    }
    const {insertMissingUptimeData} = require('../src/clickhouse');
    const {calculateUptime} = require('../src/job');
    const row = {
        timestamp: day.valueOf(),
        service,
        action,
        uptimePercentage: 100,
        totalMinutes: 1,
        downMinutes: 0,
    };
    const results = [row, {...row, action: '*'}];
    stored.push({...row, uptimePercentage: 99.99999999999999});

    await assert.rejects(insertMissingUptimeData(day, results), /connection lost/);
    await insertMissingUptimeData(day, results);
    assert.deepEqual(
        stored.map((item) => item.action),
        [action, '*'],
    );

    stored.pop();
    const tomorrow = day.clone().add(1, 'day').valueOf();
    t.mock.method(moment, 'now', () => tomorrow);
    await calculateUptime();
    assert.deepEqual(
        stored.map((item) => item.action),
        [action, '*'],
    );

    stored.pop();
    stored[0] = {...row, uptimePercentage: 99.99};
    await assert.rejects(insertMissingUptimeData(day, results), /conflicts/);
    stored[0] = {...row, totalMinutes: 2};
    await assert.rejects(insertMissingUptimeData(day, results), /conflicts/);
    await assert.rejects(insertMissingUptimeData(day, []), /No telemetry/);
    assert.equal(stored.length, 1);
});
