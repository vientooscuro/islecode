'use strict';
// Well-known package names per ecosystem, for the typo check. A real package one edit away from another belongs here
// too, or it is reported as a likely typo of its neighbour.

const names = text => new Set(text.split(/\s+/).filter(Boolean));

const npm = names(`
react react-dom preact vue svelte solid-js angular @angular/core @angular/common lit next nuxt gatsby remix astro vite
webpack webpack-cli webpack-dev-server rollup esbuild parcel turbo nx lerna babel @babel/core @babel/preset-env swc
@swc/core typescript ts-node tsx tsup tslib eslint prettier biome stylelint husky lint-staged commitlint jest ts-jest
babel-jest vitest mocha chai sinon ava tap jasmine karma cypress playwright puppeteer supertest nock msw
express koa fastify hapi nest @nestjs/core @nestjs/common connect restify body-parser cookie-parser cors helmet morgan
multer compression serve-static express-session passport jsonwebtoken jose bcrypt bcryptjs argon2 crypto-js
axios got ky superagent request node-fetch cross-fetch isomorphic-fetch undici whatwg-fetch form-data qs query-string
lodash lodash-es underscore ramda immutable immer mobx redux @reduxjs/toolkit redux-thunk redux-saga zustand jotai
recoil valtio xstate rxjs react-query @tanstack/react-query swr apollo-client @apollo/client graphql urql relay-runtime
react-router react-router-dom wouter formik react-hook-form yup zod joi ajv valibot superstruct class-validator
class-transformer moment moment-timezone dayjs date-fns luxon uuid nanoid ulid shortid cuid
chalk kleur picocolors colors color colorette ansi-colors ansi-styles strip-ansi supports-color ora cli-spinners
inquirer prompts enquirer commander yargs yargs-parser minimist meow cac arg debug ms winston pino bunyan log4js
loglevel signale dotenv dotenv-expand env-cmd cross-env cross-spawn execa shelljs zx rimraf mkdirp del fs-extra
graceful-fs glob fast-glob globby minimatch micromatch picomatch chokidar nodemon pm2 concurrently npm-run-all wait-on
semver which resolve once inherits safe-buffer readable-stream through2 pump pumpify concat-stream split2 duplexify
async bluebird p-limit p-map p-queue p-retry retry events buffer util path url punycode mime mime-types bytes
classnames clsx tailwindcss postcss autoprefixer sass less stylus styled-components @emotion/react @emotion/styled
@mui/material antd bootstrap jquery popper.js @popperjs/core framer-motion gsap three d3 chart.js recharts echarts
leaflet mapbox-gl socket.io socket.io-client ws sockjs mqtt amqplib kafkajs bull bullmq agenda cron node-cron
mongoose mongodb mysql mysql2 pg pg-promise postgres sqlite3 better-sqlite3 redis ioredis knex sequelize typeorm
prisma @prisma/client drizzle-orm kysely mikro-orm nodemailer handlebars mustache ejs pug nunjucks marked
markdown-it remark rehype unified cheerio jsdom htmlparser2 xml2js fast-xml-parser yaml js-yaml toml ini csv-parse
papaparse xlsx pdfkit pdf-lib sharp jimp canvas archiver adm-zip jszip tar unzipper iconv-lite validator
aws-sdk @aws-sdk/client-s3 firebase firebase-admin stripe twilio openai @anthropic-ai/sdk langchain
react-native expo electron electron-builder core-js regenerator-runtime object-assign deepmerge deep-equal
fast-deep-equal clone clone-deep is-plain-object is-number is-string kind-of extend merge defu klona
left-pad pad react-redux react-icons lucide-react react-select react-table react-window react-virtualized
i18next react-i18next intl-messageformat node-gyp node-addon-api bindings prebuild-install nan
http-proxy http-proxy-middleware https-proxy-agent http-errors on-finished finalhandler send etag fresh
`);

const python = names(`
requests request urllib3 httpx aiohttp httplib2 certifi charset-normalizer idna six setuptools wheel pip poetry
poetry-core hatchling flit-core build twine packaging pyparsing virtualenv pipenv tox nox pytest pytest-cov
pytest-asyncio pytest-mock pytest-xdist mock coverage hypothesis faker factory-boy freezegun responses
black ruff flake8 pylint isort mypy pyright autopep8 yapf bandit pre-commit
numpy scipy pandas polars pyarrow matplotlib seaborn plotly bokeh scikit-learn scikit-image sklearn statsmodels
torch torchvision torchaudio tensorflow keras jax jaxlib transformers tokenizers datasets accelerate diffusers
sentence-transformers huggingface-hub safetensors nltk spacy gensim xgboost lightgbm catboost onnx onnxruntime
opencv-python opencv-python-headless pillow imageio jupyter jupyterlab notebook ipython ipykernel ipywidgets
django djangorestframework flask flask-cors fastapi starlette uvicorn gunicorn hypercorn tornado sanic bottle
pyramid falcon litestar werkzeug jinja2 markupsafe itsdangerous click typer rich tqdm colorama termcolor blessed
pydantic pydantic-core pydantic-settings attrs cattrs marshmallow msgspec dataclasses-json
sqlalchemy alembic sqlmodel peewee psycopg psycopg2 psycopg2-binary asyncpg pymysql mysqlclient aiosqlite
redis hiredis pymongo motor elasticsearch celery kombu rq dramatiq apscheduler schedule
boto3 botocore s3transfer awscli google-auth google-cloud-storage google-api-python-client azure-core
azure-storage-blob openai anthropic langchain llama-index tiktoken stripe twilio sentry-sdk
pyyaml toml tomli tomli-w tomlkit ujson orjson simplejson python-dotenv python-dateutil pytz tzdata arrow
pendulum maya beautifulsoup4 bs4 lxml html5lib scrapy selenium playwright parsel
cryptography pyjwt python-jose passlib bcrypt argon2-cffi paramiko fabric pyopenssl rsa ecdsa
protobuf grpcio grpcio-tools thrift msgpack cbor2 avro zstandard lz4 brotli
loguru structlog psutil watchdog watchfiles filelock platformdirs appdirs pathspec wrapt decorator tenacity
backoff retrying cachetools diskcache typing-extensions mypy-extensions more-itertools toolz sortedcontainers
networkx sympy mpmath numba cython cffi pycparser setuptools-scm importlib-metadata zipp
docutils sphinx mkdocs mkdocs-material markdown markdown-it-py mistune pygments
openpyxl xlrd xlsxwriter python-docx python-pptx reportlab pypdf pdfminer-six pymupdf
websockets websocket-client python-socketio pika confluent-kafka kafka-python nats-py
python-multipart email-validator phonenumbers babel emoji regex chardet unidecode slugify python-slugify
`);

const cargo = names(`
serde serde_json serde_derive serde_yaml serde_repr serde_with serde_bytes toml toml_edit json5 ron bincode postcard
rmp-serde ciborium csv quick-xml roxmltree prost prost-build tonic tonic-build capnp flatbuffers
tokio tokio-util tokio-stream async-std smol futures futures-util async-trait async-channel flume crossbeam
crossbeam-channel rayon parking_lot dashmap arc-swap once_cell lazy_static spin num_cpus
hyper reqwest ureq isahc surf axum actix actix-web warp rocket poem salvo tower tower-http http http-body h2 h3
quinn rustls native-tls openssl webpki-roots url percent-encoding form_urlencoded mime mime_guess
tungstenite tokio-tungstenite sqlx diesel sea-orm rusqlite postgres tokio-postgres mysql redis mongodb sled rocksdb
clap structopt argh pico-args lexopt anyhow thiserror eyre color-eyre miette snafu failure
log env_logger tracing tracing-subscriber tracing-appender slog fern simplelog flexi_logger metrics
rand rand_core rand_chacha fastrand getrandom uuid ulid nanoid chrono time jiff humantime
regex regex-lite regex-automata fancy-regex aho-corasick memchr nom pest winnow combine logos chumsky
syn quote proc-macro2 proc-macro-error darling derive_more derive_builder strum strum_macros num_enum paste
bitflags bytes bytemuck byteorder zerocopy memmap2 smallvec arrayvec tinyvec indexmap hashbrown ahash fxhash
rustc-hash petgraph slab slotmap im rpds itertools either num num-traits num-bigint num-integer
rust_decimal ordered-float half glam nalgebra ndarray
sha1 sha2 sha3 md5 md-5 blake3 hmac aes aes-gcm chacha20poly1305 ring ed25519-dalek x25519-dalek rsa argon2
bcrypt scrypt pbkdf2 base64 hex bs58 jsonwebtoken secrecy zeroize subtle
flate2 zstd lz4 brotli snap tar zip walkdir ignore glob globset notify tempfile tempdir dirs directories home
which shellexpand path-clean camino fs-err fs2 fs4
libc nix winapi windows windows-sys cc cmake bindgen cbindgen pkg-config autocfg version_check rustc_version
semver cargo_metadata cfg-if cfg_aliases static_assertions pin-project pin-project-lite
crossterm ratatui tui termion console dialoguer indicatif colored owo-colors termcolor ansi_term nu-ansi-term yansi
textwrap unicode-width unicode-segmentation unicode-ident encoding_rs
image png jpeg-decoder resvg usvg tiny-skia winit wgpu vulkano ash glow egui eframe iced gtk gtk4 tauri slint
wasm-bindgen js-sys web-sys wasm-bindgen-futures serde-wasm-bindgen
criterion proptest quickcheck insta mockall wiremock mockito rstest pretty_assertions assert_cmd predicates trybuild
tree-sitter pulldown-cmark comrak syntect minijinja tera askama handlebars maud
git2 gix libloading dunce mimalloc tikv-jemallocator
`);

const go = names(`
github.com/gin-gonic/gin github.com/labstack/echo github.com/gofiber/fiber github.com/gorilla/mux
github.com/gorilla/websocket github.com/gorilla/sessions github.com/go-chi/chi github.com/go-chi/cors
github.com/julienschmidt/httprouter github.com/valyala/fasthttp github.com/go-resty/resty github.com/rs/cors
github.com/spf13/cobra github.com/spf13/viper github.com/spf13/pflag github.com/spf13/cast github.com/spf13/afero
github.com/urfave/cli github.com/alecthomas/kong github.com/sirupsen/logrus go.uber.org/zap go.uber.org/fx
go.uber.org/multierr go.uber.org/atomic go.uber.org/goleak github.com/rs/zerolog github.com/go-kit/kit
github.com/go-logr/logr k8s.io/klog k8s.io/client-go k8s.io/api k8s.io/apimachinery sigs.k8s.io/yaml
github.com/stretchr/testify github.com/onsi/ginkgo github.com/onsi/gomega github.com/golang/mock go.uber.org/mock
github.com/google/go-cmp github.com/DATA-DOG/go-sqlmock github.com/h2non/gock github.com/jarcoal/httpmock
gorm.io/gorm gorm.io/driver/postgres gorm.io/driver/mysql gorm.io/driver/sqlite github.com/jmoiron/sqlx
github.com/jackc/pgx github.com/lib/pq github.com/go-sql-driver/mysql github.com/mattn/go-sqlite3 modernc.org/sqlite
go.mongodb.org/mongo-driver github.com/redis/go-redis github.com/go-redis/redis github.com/gomodule/redigo
github.com/golang-migrate/migrate github.com/pressly/goose entgo.io/ent go.etcd.io/bbolt go.etcd.io/etcd
github.com/dgraph-io/badger github.com/segmentio/kafka-go github.com/IBM/sarama github.com/nats-io/nats.go
github.com/rabbitmq/amqp091-go github.com/streadway/amqp
google.golang.org/grpc google.golang.org/protobuf github.com/golang/protobuf github.com/gogo/protobuf
github.com/grpc-ecosystem/grpc-gateway google.golang.org/genproto google.golang.org/api cloud.google.com/go
github.com/aws/aws-sdk-go github.com/aws/aws-sdk-go-v2 github.com/Azure/azure-sdk-for-go github.com/minio/minio-go
github.com/google/uuid github.com/gofrs/uuid github.com/satori/go.uuid github.com/oklog/ulid github.com/rs/xid
github.com/golang-jwt/jwt github.com/dgrijalva/jwt-go golang.org/x/crypto golang.org/x/net golang.org/x/sys
golang.org/x/text golang.org/x/sync golang.org/x/time golang.org/x/oauth2 golang.org/x/term golang.org/x/tools
golang.org/x/mod golang.org/x/exp golang.org/x/image golang.org/x/xerrors
github.com/pkg/errors github.com/hashicorp/go-multierror github.com/hashicorp/errwrap github.com/hashicorp/consul
github.com/hashicorp/vault github.com/hashicorp/go-version github.com/hashicorp/hcl github.com/hashicorp/golang-lru
github.com/mitchellh/mapstructure github.com/mitchellh/go-homedir github.com/joho/godotenv github.com/caarlos0/env
github.com/kelseyhightower/envconfig gopkg.in/yaml.v2 gopkg.in/yaml.v3 github.com/go-yaml/yaml
github.com/BurntSushi/toml github.com/pelletier/go-toml github.com/json-iterator/go github.com/tidwall/gjson
github.com/tidwall/sjson github.com/goccy/go-json github.com/bytedance/sonic github.com/buger/jsonparser
github.com/go-playground/validator github.com/asaskevich/govalidator github.com/shopspring/decimal
github.com/prometheus/client_golang github.com/prometheus/common go.opentelemetry.io/otel
github.com/getsentry/sentry-go github.com/DataDog/datadog-go github.com/opentracing/opentracing-go
github.com/fsnotify/fsnotify github.com/robfig/cron github.com/cenkalti/backoff github.com/patrickmn/go-cache
github.com/allegro/bigcache github.com/dustin/go-humanize github.com/fatih/color github.com/mattn/go-isatty
github.com/mattn/go-colorable github.com/olekukonko/tablewriter github.com/schollz/progressbar
github.com/charmbracelet/bubbletea github.com/charmbracelet/lipgloss github.com/charmbracelet/bubbles
github.com/docker/docker github.com/docker/go-connections github.com/opencontainers/image-spec
github.com/go-git/go-git github.com/google/go-github github.com/davecgh/go-spew github.com/pmezard/go-difflib
github.com/samber/lo github.com/thoas/go-funk github.com/google/wire github.com/swaggo/swag
`);

const ruby = names(`
rails railties activesupport activerecord activemodel actionpack actionview actionmailer activejob activestorage
actioncable rack rack-test rack-cors sinatra puma unicorn thin passenger rake bundler thor rubygems-update
rspec rspec-core rspec-rails rspec-mocks minitest test-unit capybara selenium-webdriver webmock vcr factory_bot
factory_bot_rails faker shoulda-matchers simplecov database_cleaner timecop cucumber guard
rubocop rubocop-rails rubocop-rspec rubocop-performance standard brakeman reek solargraph sorbet
pg mysql2 sqlite3 sequel redis hiredis mongoid sidekiq resque delayed_job good_job solid_queue
devise omniauth pundit cancancan warden bcrypt jwt doorkeeper rack-attack
nokogiri json multi_json oj yajl-ruby builder jbuilder msgpack
httparty faraday rest-client excon typhoeus httpclient http net-http
haml slim erubi erubis liquid kramdown redcarpet commonmarker
sass-rails sassc-rails tailwindcss-rails jsbundling-rails importmap-rails turbo-rails stimulus-rails sprockets
carrierwave paperclip shrine aws-sdk-s3 aws-sdk mini_magick image_processing
kaminari will_paginate pagy ransack friendly_id paper_trail acts_as_list ancestry
pry byebug debug irb dotenv dotenv-rails figaro lograge sentry-ruby newrelic_rpm
zeitwerk concurrent-ruby tzinfo i18n mime-types addressable public_suffix loofah rails-html-sanitizer
listen ffi bootsnap spring web-console capistrano mail nio4r websocket-driver crass racc
dry-types dry-struct dry-validation stripe twilio-ruby jekyll fastlane cocoapods xcodeproj
`);

const php = names(`
laravel/framework laravel/tinker laravel/sanctum laravel/passport laravel/horizon laravel/pint laravel/sail
illuminate/support illuminate/database symfony/symfony symfony/console symfony/http-foundation
symfony/http-kernel symfony/process symfony/finder symfony/yaml symfony/routing symfony/var-dumper
symfony/event-dispatcher symfony/dependency-injection symfony/config symfony/mailer symfony/validator
symfony/serializer symfony/translation symfony/cache symfony/filesystem symfony/dotenv symfony/flex
symfony/framework-bundle symfony/twig-bundle twig/twig doctrine/orm doctrine/dbal doctrine/inflector
doctrine/collections doctrine/annotations doctrine/migrations guzzlehttp/guzzle guzzlehttp/psr7
guzzlehttp/promises psr/log psr/container psr/http-message psr/cache psr/simple-cache monolog/monolog
phpunit/phpunit mockery/mockery pestphp/pest phpstan/phpstan vimeo/psalm friendsofphp/php-cs-fixer
squizlabs/php_codesniffer fakerphp/faker fzaninotto/faker nesbot/carbon ramsey/uuid vlucas/phpdotenv
league/flysystem league/csv league/commonmark league/oauth2-server league/oauth2-client firebase/php-jwt
lcobucci/jwt phpoffice/phpspreadsheet dompdf/dompdf mpdf/mpdf intervention/image predis/predis
aws/aws-sdk-php google/apiclient stripe/stripe-php twilio/sdk sentry/sentry swiftmailer/swiftmailer
phpmailer/phpmailer composer/composer composer/installers nikic/php-parser egulias/email-validator
spatie/laravel-permission barryvdh/laravel-debugbar barryvdh/laravel-ide-helper livewire/livewire
inertiajs/inertia-laravel filament/filament slim/slim cakephp/cakephp codeigniter4/framework yiisoft/yii2
`);

const swift = names(`
alamofire moya snapkit kingfisher sdwebimage nuke rxswift combinemoya swiftyjson lottie-ios lottie-spm realm-swift
grdb.swift sqlite.swift firebase-ios-sdk swift-argument-parser swift-collections swift-algorithms swift-log swift-nio
swift-nio-ssl swift-crypto swift-syntax swift-format swift-metrics swift-system swift-atomics swift-async-algorithms
swift-numerics swift-protobuf swift-composable-architecture swift-dependencies swift-snapshot-testing
swift-custom-dump async-http-client vapor fluent leaf quick nimble ohhttpstubs mocker swinject factory resolver
keychainaccess keychainswift cryptoswift zipfoundation starscream reachability.swift cocoalumberjack
swiftybeaver sentry-cocoa swiftlint swiftformat charts danielgindi-charts hero iqkeyboardmanager
purchases-ios appauth-ios google-signin-ios grpc-swift apollo-ios sparkle yams
`);

module.exports = { TOP: { npm, python, cargo, go, ruby, php, swift } };
