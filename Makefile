.DEFAULT_GOAL := help
.PHONY: help test test-agent test-all test-schematic

help:
	@printf '%s\n' \
	  'Available targets:' \
	  '  make test            Run the existing unit-test suite' \
	  '  make test-agent      Run the existing agent integration suite' \
	  '  make test-all        Run the existing aggregate test suite' \
	  '  make test-schematic  Run the focused schematic foundation test'

test:
	npm test

test-agent:
	npm run test:agent

test-all:
	npm run test:all

test-schematic:
	node --test test/schematic/core-formats.test.mjs
