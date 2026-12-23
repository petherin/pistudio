PROVIDER ?= github-copilot

.DEFAULT_GOAL := help
.PHONY: help docker logs stop login login-key run test

help: ## List the targets
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  make %-10s %s\n", $$1, $$2}'

docker: ## Build and start in Docker, then print the address
	docker compose up -d --build
	@echo "Pi Studio: http://$$(docker compose port studio 8080)"

logs: ## Follow the Docker logs
	docker compose logs -f studio

stop: ## Stop the Docker container (saved data is kept)
	docker compose down

login: ## Docker: account sign-in (PROVIDER=github-copilot)
	docker compose exec studio pi auth login $(PROVIDER) --no-browser

login-key: ## Docker: save an API key (PROVIDER=anthropic)
	docker compose exec studio pi auth login $(PROVIDER) --api-key

run: ## Run on this machine (needs Node and Pi)
	npm install
	npm start

test: ## Run the tests on this machine
	npm install
	npm test

gh-login: ## Docker: sign in to GitHub for cloud agents
	docker compose exec studio gh auth login --web
