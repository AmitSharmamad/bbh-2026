"""Judge tool: ask the same yes/no questions about every line of a JSONL file.

Each line is sent to the Gemini Decisions API (gemini-decision-1) on its own, 100
requests at a time. Every question is asked as a yes/no question, and its answer is
the probability of yes.
"""

import json
import os
import time

from dotenv import load_dotenv
from google import genai
from langchain.tools import tool
from langchain_core.decisions import Noul
from langchain_google_genai import GoogleGenAIClassifier

from .files import read_file, write_file
from .reason import Reason

load_dotenv()

BATCH_SIZE = 100

# One client shared by all requests: left to itself, the classifier creates one per
# thread on first use, and concurrent requests then find theirs already closed.
classifier = GoogleGenAIClassifier(model="gemini-decision-1", client=genai.Client(api_key=os.environ["GOOGLE_API_KEY"]))


@tool(parse_docstring=True)
def judge(reason: Reason, questions: list[str], input_file: str) -> str:
    """Ask the same yes/no questions about every line of a JSONL file.

    Each line of input_file is one datapoint, judged on its own, 100 at a time.
    Every answer is the probability that the answer is yes, from 0.01 to 0.99:
    near 1 means yes, near 0 means no, near 0.5 means unsure. The results are
    written next to the input, as <name>.judged.jsonl, one JSON line per input line:
    {"line": 17, "input": {...the original datapoint...}, "answers": [0.94, 0.12], "error": null}
    answers[i] is the answer to questions[i].

    Returns the path of the results file and how many lines were judged or failed,
    not the results themselves. Read it with python or load it into clickhouse.

    Args:
        reason: Why you are making this call, in one short plain sentence the auditor
            watching can follow, such as 'Find vendors paid twice for the same invoice'.
        questions: Yes/no questions to ask about each datapoint.
        input_file: A JSONL file in /files, one datapoint per line.
    """
    started = time.time()
    asked = {f"q{i}": Noul(instructions=question) for i, question in enumerate(questions)}
    lines = [(n, json.loads(text)) for n, text in enumerate(read_file(input_file).decode().splitlines(), 1) if text.strip()]

    out = []
    for i in range(0, len(lines), BATCH_SIZE):
        batch = lines[i : i + BATCH_SIZE]
        results = classifier.batch(
            [{"state": data, "questions": asked} for _, data in batch],
            config={"max_concurrency": BATCH_SIZE},
            return_exceptions=True,
        )
        for (number, data), result in zip(batch, results):
            failed = isinstance(result, Exception)
            out.append({
                "line": number,
                "input": data,
                "answers": None if failed else [result.nouls[key].noul for key in asked],
                "error": f"{type(result).__name__}: {result}" if failed else None,
            })

    output_file = input_file.removesuffix(".jsonl") + ".judged.jsonl"
    write_file(output_file, "".join(json.dumps(row) + "\n" for row in out).encode())
    failed = sum(row["error"] is not None for row in out)
    return f"judged {len(out) - failed} of {len(out)} lines ({failed} failed) into {output_file} in {time.time() - started:.0f}s"
