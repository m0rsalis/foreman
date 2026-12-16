NODE_TEST = node --experimental-strip-types --no-warnings --test

.PHONY: check test test-panel test-engine test-queue test-init test-tools lint typecheck preview

check: lint typecheck test ## Everything: lint, type check, all tests

test: test-panel test-engine test-init test-tools test-queue ## All tests

test-panel: ## Panel readers and drawing (Node 22.6 or newer)
	$(NODE_TEST) test/data_test.mjs

test-engine: ## The pane through Claude Code's own plugin test kit
	claude plugin test plugin

test-init: ## The init on scratch repos: files, idempotence, edits kept
	bash test/init_test.sh

test-tools: ## lead_status.py, run_action.sh, needs_lead.py, quiet.sh, claude-agents.sh, usage tools
	python3 -B -m unittest discover -s test -p 'test_*.py'
	bash test/tools_test.sh
	bash test/lead_status_test.sh
	bash test/needs_lead_test.sh
	bash test/quiet_test.sh
	bash test/claude_agents_test.sh
	bash test/usage_test.sh

test-queue: ## queue.sh: limits, stale locks, FIFO; the full check and its cache (about two minutes)
	bash test/queue_test.sh
	bash test/check_speed_test.sh

lint: ## shellcheck, Python, plugin validate, word and style scans
	bash test/lint.sh

typecheck: ## The hooks module against Claude Code's API declarations
	bash test/typecheck.sh

preview: ## Print the pane as text for the repo in REPO (default: this one); EXPAND=1 opens every folded part
	node --experimental-strip-types --no-warnings test/preview.mjs $(REPO) $(if $(EXPAND),--expand)
