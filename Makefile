# Developer shortcuts for the TokenTelemetry backend.
#
#   make help              list targets and profiling env vars
#   make profile           sample the running backend with py-spy
#   make profile-workload  same, with request traffic in the background
#   make test-backend      run the backend pytest suite

.DEFAULT_GOAL := help

VENV_PY := $(wildcard backend/venv/bin/python)
PYTHON ?= $(if $(VENV_PY),$(CURDIR)/$(VENV_PY),python3)

# Forward profile options only when they are set on the command line or env.
PROFILE_ARGS = \
	$(if $(PID),--pid $(PID),) \
	$(if $(DURATION),--duration $(DURATION),) \
	$(if $(RATE),--rate $(RATE),) \
	$(if $(OUTPUT),--output $(OUTPUT),)

# profile-workload needs a duration to know how long to keep firing requests.
LOAD_DURATION = $(if $(DURATION),$(DURATION),15)

.PHONY: help profile profile-workload test-backend

help:
	@echo "TokenTelemetry developer targets:"
	@echo ""
	@echo "  make profile           Sample the running backend with py-spy and save a"
	@echo "                         Speedscope flame graph to profiles/."
	@echo "  make profile-workload  Fire request traffic at the backend while profiling,"
	@echo "                         so the flame graph shows active request handling."
	@echo "  make test-backend      Run pytest across backend/test_*.py."
	@echo ""
	@echo "Profile options (make profile DURATION=30 RATE=200):"
	@echo "  PID=<pid>       Backend PID (default: auto-detect on TT_API_PORT)."
	@echo "  DURATION=<sec>  Sampling duration (default: 15)."
	@echo "  RATE=<hz>       Sampling rate (default: 100)."
	@echo "  OUTPUT=<path>   Output file (default: profiles/speedscope_<timestamp>.json)."
	@echo ""
	@echo "Environment variables:"
	@echo "  TT_API_PORT     Backend port (default: 8000)."
	@echo "  TT_PROFILE=1    Enable the backend's in-process profile instrumentation."
	@echo "  TT_CPROFILE=1   Enable cProfile around backend request handling."
	@echo "  TT_OTEL=1       Export backend traces through OpenTelemetry."
	@echo ""
	@echo "First-time setup for profiling:"
	@echo "  pip install -r backend/requirements-dev.txt"

profile:
	./scripts/profile_server.sh $(PROFILE_ARGS)

profile-workload:
	@PORT="$${TT_API_PORT:-8000}"; \
	DUR="$(LOAD_DURATION)"; \
	DUR_INT=$${DUR%.*}; \
	END=$$(( $$(date +%s) + DUR_INT + 2 )); \
	BASE="http://127.0.0.1:$$PORT"; \
	echo "Generating load against $$BASE for $${DUR}s"; \
	( while [ "$$(date +%s)" -lt "$$END" ]; do \
	    curl -fsS -o /dev/null "$$BASE/sessions?fresh=1" 2>/dev/null || true & \
	    curl -fsS -o /dev/null "$$BASE/analytics" 2>/dev/null || true & \
	    curl -fsS -o /dev/null "$$BASE/projects" 2>/dev/null || true & \
	    curl -fsS -o /dev/null "$$BASE/config" 2>/dev/null || true & \
	    wait; \
	    sleep 0.2; \
	  done ) & \
	LOAD_PID=$$!; \
	./scripts/profile_server.sh $(PROFILE_ARGS); \
	STATUS=$$?; \
	kill "$$LOAD_PID" 2>/dev/null || true; \
	wait "$$LOAD_PID" 2>/dev/null || true; \
	exit $$STATUS

test-backend:
	@cd backend && for f in test_*.py; do \
		echo "Running $$f..."; \
		$(PYTHON) -m pytest "$$f" -q || exit 1; \
	done
