"""``python -m nunchi_analysis.worker``."""

from nunchi_analysis.worker.cli import main

if __name__ == "__main__":  # a child process of the sandbox may import this module, too
    raise SystemExit(main())
