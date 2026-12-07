COMPOSE ?= docker compose

.PHONY: install build lint test up down logs smoke smoke-local

install:
	npm ci

build:
	npm run build

lint:
	npm run lint

test:
	npm test

## Build the images and start edge, control, dns, the sample upstream and the load generator.
up:
	$(COMPOSE) up -d --build

down:
	$(COMPOSE) --profile smoke down -v --remove-orphans

logs:
	$(COMPOSE) logs --no-color --tail=200

## Seed configuration through the signed control API and check 200, 403, 429 and a challenge round trip.
smoke:
	$(COMPOSE) --profile smoke run --rm smoke

## The same checks without Docker: starts the stack in one Node process and runs the smoke test.
smoke-local:
	npm run build
	npm run smoke:local
