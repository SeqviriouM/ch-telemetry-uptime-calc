const moment = require('moment');

const {streamTelemetryBatches, insertMissingUptimeData} = require('./clickhouse');

async function calculateUptime(daysAgo = 1) {
    const day = moment().subtract(daysAgo, 'days');
    const rows = await calculateUptimeForDate(day);
    await insertMissingUptimeData(day, rows, 3);
}

async function calculateUptimeForDate(targetDate) {
    const date = targetDate.format('YYYY-MM-DD');
    console.log(`Calculating uptime for date: ${date}`);

    const uptimeResults = [];
    const actionMinutes = new Map();
    const serviceMinutes = new Set();
    const serviceDownMinutes = new Set();
    let readRows = 0;
    let skippedRows = 0;
    let service;
    let action;

    function addResult(resultAction, totalMinutes, downMinutes) {
        const uptime = ((totalMinutes - downMinutes) / totalMinutes) * 100;
        uptimeResults.push({
            timestamp: targetDate.valueOf(),
            service,
            action: resultAction,
            uptimePercentage: Math.round(uptime * 100) / 100,
            totalMinutes,
            downMinutes,
        });
    }

    function finishAction() {
        let downMinutes = 0;
        for (const [minute, counts] of actionMinutes) {
            serviceMinutes.add(minute);
            if (counts.errors * 20 > counts.requests) {
                downMinutes++;
                serviceDownMinutes.add(minute);
            }
        }
        addResult(action, actionMinutes.size, downMinutes);
        actionMinutes.clear();
    }

    // Запрос сортирует по service и action, поэтому завершённую группу можно сразу освободить.
    for await (const batch of streamTelemetryBatches(targetDate)) {
        readRows += batch.length;
        for (const row of batch) {
            const record = row.json();
            if (!record.service?.trim() || !record.action?.trim()) {
                skippedRows++;
                continue;
            }

            if (actionMinutes.size && (record.service !== service || record.action !== action)) {
                finishAction();
                if (record.service !== service) {
                    addResult('*', serviceMinutes.size, serviceDownMinutes.size);
                    serviceMinutes.clear();
                    serviceDownMinutes.clear();
                }
            }

            service = record.service;
            action = record.action;
            const minute = moment(record.timestamp).format('YYYY-MM-DD HH:mm');
            let counts = actionMinutes.get(minute);
            if (!counts) {
                counts = {requests: 0, errors: 0};
                actionMinutes.set(minute, counts);
            }
            counts.requests++;
            if (record.responseStatus >= 500 && record.responseStatus < 600) {
                counts.errors++;
            }
        }
    }

    if (actionMinutes.size) {
        finishAction();
        addResult('*', serviceMinutes.size, serviceDownMinutes.size);
    }
    console.log(`Telemetry for ${date}: read=${readRows} skipped=${skippedRows}`);
    return uptimeResults;
}

module.exports = {
    calculateUptime,
    calculateUptimeForDate,
};
