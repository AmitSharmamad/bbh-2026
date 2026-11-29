"""Python tool: run the agent's code in the sandbox container."""

import os
import subprocess

from dotenv import load_dotenv
from langchain.tools import tool

from .reason import Reason

load_dotenv()


@tool
def python(reason: Reason, code: str) -> str:
    """Run Python code in the sandbox and return what it printed: stdout, then stderr.

    Each call is a new Python 3.13 process started in /files, so variables do not
    carry over between calls but files do. /files holds the input files and is where
    to write output. There is no network. numpy, pandas, pyarrow, polars, openpyxl,
    scipy and networkx are installed.
    """
    result = subprocess.run(
        ["docker", "exec", "-i", os.environ["SANDBOX_CONTAINER"], "python", "-"],
        input=code,
        capture_output=True,
        text=True,
    )
    return result.stdout + result.stderr
