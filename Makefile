PYTHON ?= .local/harness-lab/config-check-env/bin/python
BASE ?= origin/main

.PHONY: check lint format format-check coverage

check:
	"$(PYTHON)" -m ruff check scripts tests
	"$(PYTHON)" scripts/check_docs.py
	"$(PYTHON)" scripts/check_harness_config.py configs/local-hermes.json
	"$(PYTHON)" scripts/check_harness_config.py configs/local-hermes-ollama.json
	"$(PYTHON)" scripts/check_context_events.py tests/fixtures/context-events.json
	"$(PYTHON)" scripts/check_python_gate.py format-added --base "$(BASE)"
	"$(PYTHON)" -m coverage run -m unittest discover -s tests -v
	"$(PYTHON)" -m coverage report
	"$(PYTHON)" -m coverage json -o coverage.json
	"$(PYTHON)" scripts/check_python_gate.py diff-coverage --base "$(BASE)" --coverage coverage.json
	"$(PYTHON)" -m coverage html -d htmlcov
	"$(PYTHON)" -m compileall -q scripts tests

lint:
	"$(PYTHON)" -m ruff check scripts tests

format:
	"$(PYTHON)" -m ruff format scripts tests

format-check:
	"$(PYTHON)" -m ruff format --check scripts tests

coverage:
	"$(PYTHON)" -m coverage run -m unittest discover -s tests -q
	"$(PYTHON)" -m coverage report -m
	"$(PYTHON)" -m coverage html -d htmlcov
	"$(PYTHON)" -m coverage json -o coverage.json
	"$(PYTHON)" scripts/check_python_gate.py diff-coverage --base "$(BASE)" --coverage coverage.json
