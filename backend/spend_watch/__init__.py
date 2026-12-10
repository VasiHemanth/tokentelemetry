"""Spend Watch: an opt-in agent that watches this machine's AI spend, finds
problems, explains them, and posts a digest and alerts to a team channel.

Layout (each module is small and testable on its own):

  - ``config``     settings, channels (with secrets) and run state on disk, plus
                   input validation and URL masking.
  - ``source``     the data-access seam: normalized session rows for a time range.
  - ``detectors``  pure, deterministic detectors over rows + settings + now.
  - ``narrative``  the deterministic digest, the optional summarizer narrative
                   and the bounded "investigate" step.
  - ``delivery``   Slack / Teams / generic webhook payloads and the HTTP sender.
  - ``engine``     one analysis run, the background scheduler and run history.
  - ``api``        the FastAPI routes (``/spend-watch/*``).

Design record: docs/adr/0009-spend-watch-agent.md. Nothing in this package runs
or sends anything unless the user turns Spend Watch on or calls a route.
"""
