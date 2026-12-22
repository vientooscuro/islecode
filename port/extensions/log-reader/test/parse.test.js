'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseLine } = require('../lib/parse');

const AT = Date.UTC(2026, 0, 2, 3, 4, 5, 678);
const ISO = '2026-01-02T03:04:05.678Z';

const cases = {
	pino: [`{"level":50,"time":${AT},"pid":7,"hostname":"h","name":"api","msg":"boom"}`, 4, 'api', 'boom'],
	bunyan: [`{"name":"api","hostname":"h","pid":7,"level":40,"msg":"boom","time":"${ISO}","v":0}`, 3, 'api', 'boom'],
	winston: [`{"level":"warn","message":"boom","service":"api","timestamp":"${ISO}"}`, 3, 'api', 'boom'],
	zap: [`{"level":"error","ts":${AT / 1000},"logger":"api","caller":"a/b.go:4","msg":"boom"}`, 4, 'api', 'boom'],
	slog: [`{"time":"${ISO}","level":"DEBUG+2","msg":"boom","logger":"api"}`, 1, 'api', 'boom'],
	logback: [`{"@timestamp":"${ISO}","level":"INFO","logger_name":"api","message":"boom","thread_name":"main"}`, 2, 'api', 'boom'],
	structlog: [`{"event":"boom","level":"info","logger":"api","timestamp":"${ISO}"}`, 2, 'api', 'boom'],
	serilog: [`{"@t":"${ISO}","@mt":"boom","SourceContext":"api"}`, 2, 'api', 'boom'],
	otel: [`{"Timestamp":"${AT}000000","SeverityNumber":17,"Body":{"stringValue":"boom"},"Resource":{"service.name":"api"},"Attributes":[{"key":"k","value":{"stringValue":"v"}}]}`, 4, 'api', 'boom'],
	logfmt: [`time=${ISO} level=warn service=api msg="boom" n=3`, 3, 'api', 'boom'],
	plain: [`${ISO} ERROR api: boom`, 4, 'api', 'boom'],
	logbackText: [`2026-01-02 03:04:05,678Z [main] WARN  api - boom`, 3, 'api', 'boom'],
	docker: [`${ISO} {"level":"info","msg":"boom","logger":"api"}`, 2, 'api', 'boom'],
};

for (const [name, [line, level, logger, message]] of Object.entries(cases)) {
	test(`${name} gives time, level, logger and message`, () => {
		const event = parseLine(line);
		assert.deepEqual([event.time, event.level, event.logger, event.message], [AT, level, logger, message]);
	});
}

test('nested objects flatten, a stack field becomes lines, lines of a trace are no events', () => {
	const event = parseLine(JSON.stringify({ level: 50, err: { message: 'x', stack: 'Error: x\n    at a (/app/a.js:1:2)' }, req: { id: 'r1' } }));
	assert.equal(event.fields.get('req.id'), 'r1');
	assert.equal(event.stack.length, 2);
	for (const line of ['    at a (/app/a.js:1:2)', 'Caused by: java.io.IOException', 'ValueError: bad', 'Traceback (most recent call last):', 'Error handling failed', 'Error: timeout']) {
		assert.equal(parseLine(line), null, line);
	}
});

test('a level word without a time needs capitals or a bracket', () => {
	assert.equal(parseLine('ERROR:root:boom').level, 4);
	assert.equal(parseLine('[warn] boom').level, 3);
	assert.equal(parseLine('Warning signs were there'), null);
});

test('plain trailing pairs are fields', () => {
	const event = parseLine(`${ISO} INFO served path=/a status=200`);
	assert.deepEqual([event.message, event.fields.get('status')], ['served', '200']);
});

test('huge and hostile lines parse in linear time', () => {
	const start = Date.now();
	for (const line of ['a'.repeat(1 << 20), `level=info ${'k="'.repeat(1 << 18)}`, `${ISO} INFO ${'a.'.repeat(1 << 19)}=`, '{'.repeat(1 << 20)]) {
		parseLine(line);
	}
	assert.ok(Date.now() - start < 10_000);
});

test('an OTLP export line holds many records, each with its resource and scope', () => {
	const record = (n, severity) => ({ timeUnixNano: `${AT + n}000000`, severityNumber: severity, body: { stringValue: `m${n}` }, traceId: 't1', attributes: [{ key: 'k', value: { intValue: `${n}` } }] });
	const line = JSON.stringify({ resourceLogs: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'api' } }] }, scopeLogs: [{ scope: { name: 'db' }, logRecords: [record(1, 9), record(2, 17)] }] }] });
	const events = parseLine(line);
	assert.deepEqual(events.map(event => [event.time - AT, event.level, event.logger, event.message, event.fields.get('attributes.k'), event.fields.get('traceId')]), [[1, 2, 'api', 'm1', '1', 't1'], [2, 4, 'api', 'm2', '2', 't1']]);
});
