.DEFAULT_GOAL := help
.PHONY: help run test

help: ## List the targets
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  make %-10s %s\n", $$1, $$2}'

run: ## Run on this machine (needs Node and Pi)
	npm install
	npm start

test: ## Run the tests on this machine
	npm install
	npm test
