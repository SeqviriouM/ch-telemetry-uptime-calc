const assert = require('node:assert/strict');
const test = require('node:test');

const client = require('@clickhouse/client');
const moment = require('moment');

test('counts action and service downtime across streamed batches', async (t) => {
    const day = moment('2024-02-29');
    const minute = (action, time, status, requests = 1, service = 'api') =>
        Array.from({length: requests}, () => ({
            json: () => ({
                service,
                action,
                timestamp: `2024-02-29 12:${time}:00`,
                responseStatus: status,
            }),
        }));
    const batches = [
        minute(' ', '00', 503),
        minute('a', '00', 200, 19),
        [...minute('a', '01', 503), ...minute('a', '00', 500)],
        [...minute('b', '01', 503), ...minute('b', '02', 200)],
        minute('b', '00', 200, 1, 'web'),
    ];
    let readError = null;
    let closed = 0;
    const fakeClient = {
        query: async ({query, query_params: params}) => {
            assert.match(query, /ORDER BY service, action/);
            assert.equal(params.date, '2024-02-29');
            return {
                async *stream() {
                    yield* batches;
                    if (readError) throw readError;
                },
            };
        },
        close: async () => {
            closed++;
        },
    };
    t.mock.getter(client, 'createClient', () => () => fakeClient);
    for (const name of ['CH_HOST', 'CH_USER', 'CH_PASSWORD', 'CH_DATABASE', 'CH_TABLE']) {
        process.env[name] = 'test';
    }
    const {calculateUptimeForDate} = require('../src/job');
    const rows = await calculateUptimeForDate(day);
    assert.deepEqual(
        rows.map(({service, action, totalMinutes, downMinutes, uptimePercentage}) => [
            service,
            action,
            totalMinutes,
            downMinutes,
            uptimePercentage,
        ]),
        [
            ['api', 'a', 2, 1, 50],
            ['api', 'b', 2, 1, 50],
            ['api', '*', 3, 1, 66.67],
            ['web', 'b', 1, 0, 100],
            ['web', '*', 1, 0, 100],
        ],
    );
    readError = new Error('incomplete stream');
    await assert.rejects(calculateUptimeForDate(day), readError);
    assert.equal(closed, 2);
});
