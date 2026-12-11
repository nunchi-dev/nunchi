"""The analysis worker: analyses the capture server's bundles and hands the results back.

``python -m nunchi_analysis.worker`` (or ``nunchi-analysis-worker``) talks to the admin listener of
``nunchi-server`` (docs/specs/server-api.md, "Admin API"). How it works: analysis/docs/worker.md.

- ``client``: the admin API over ``http.client``;
- ``bundletar``: an exported bundle, unpacked and verified;
- ``result``: what one bundle gives, computed in a process that may be killed (``sandbox``);
- ``dataset`` and ``population``: the index of contributed sessions, and a visitor's uniqueness
  among them;
- ``stats``: the daily report statistics;
- ``backlog`` and ``service``: what is analysed next, and the loops.
"""
