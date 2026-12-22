'use strict';
// Libraries that do the same job, by ecosystem. Only jobs where one project rarely wants two.

const table = {
	npm: {
		'date handling': 'moment dayjs date-fns luxon',
		'HTTP requests': 'axios got ky superagent request node-fetch cross-fetch undici',
		'unique ids': 'uuid nanoid ulid shortid cuid',
		'utility functions': 'lodash lodash-es underscore ramda',
		'state management': 'redux @reduxjs/toolkit zustand jotai recoil mobx valtio',
		'schema validation': 'zod yup joi valibot superstruct',
		'server framework': 'express koa fastify @hapi/hapi restify',
		'argument parsing': 'commander yargs meow cac',
		logging: 'winston pino bunyan log4js',
		'terminal colors': 'chalk kleur picocolors colorette ansi-colors',
		'test running': 'jest vitest mocha ava jasmine',
		'CSS class joining': 'classnames clsx',
		'database access': 'sequelize typeorm prisma @prisma/client drizzle-orm knex kysely mikro-orm',
	},
	python: {
		'HTTP requests': 'requests httpx aiohttp urllib3 httplib2',
		'date handling': 'arrow pendulum maya',
		'web framework': 'django flask fastapi starlette tornado sanic bottle pyramid falcon litestar',
		'argument parsing': 'click typer docopt fire',
		logging: 'loguru structlog',
		'JSON encoding': 'orjson ujson simplejson',
		formatting: 'black yapf autopep8',
	},
	cargo: {
		'error handling': 'anyhow eyre failure',
		'HTTP requests': 'reqwest ureq isahc surf',
		'server framework': 'axum actix-web warp rocket poem salvo',
		'date handling': 'chrono time jiff',
		'argument parsing': 'clap structopt argh pico-args lexopt',
		'async runtime': 'tokio async-std smol',
		logging: 'log4rs env_logger fern simplelog flexi_logger',
	},
	go: {
		'server framework': 'github.com/gin-gonic/gin github.com/labstack/echo github.com/gofiber/fiber github.com/gorilla/mux github.com/go-chi/chi',
		logging: 'github.com/sirupsen/logrus go.uber.org/zap github.com/rs/zerolog',
		'unique ids': 'github.com/google/uuid github.com/gofrs/uuid github.com/satori/go.uuid',
		'argument parsing': 'github.com/spf13/cobra github.com/urfave/cli github.com/alecthomas/kong',
	},
	ruby: {
		'HTTP requests': 'httparty faraday rest-client excon typhoeus httpclient http',
		pagination: 'kaminari will_paginate pagy',
	},
	php: { 'date handling': 'nesbot/carbon cakephp/chronos' },
	swift: {
		'image loading': 'kingfisher sdwebimage nuke',
		'HTTP requests': 'alamofire moya',
		logging: 'cocoalumberjack swiftybeaver swift-log',
	},
};

const PURPOSES = Object.fromEntries(
	Object.entries(table).map(([ecosystem, jobs]) => [ecosystem, new Map(Object.entries(jobs).flatMap(([job, list]) => list.split(' ').map(name => [name, job])))]),
);

module.exports = { PURPOSES };
