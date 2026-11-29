"""Case tool: the agent puts one person forward for the human investigator to review.

The agent never accuses anyone. It files a case (or a suspect) here, and the page shows
it to the investigator as a case file: the person, the entries, the documents (each one
opens from the sandbox), and the reasoning. The fields that the accuse API needs are
checked against its limits now, so a case the investigator approves can be sent as is.
"""

from typing import Literal

from langchain.tools import ToolRuntime, tool
from pydantic import BaseModel, Field

from .. import cases
from .files import missing_files
from .reason import Reason


class CaseDocument(BaseModel):
    document_id: str = Field(description="The document_id from the PBC response, for example d-0a1b2c3d4e5f60718293.")
    transaction_id: str = Field(description="The ledger Entry number this document came with.")
    file_path: str = Field(description="Where you saved it in the sandbox, under /files/documents/.")
    shows: str = Field(description="What this document shows about the person, in one or two plain sentences.")


@tool(parse_docstring=True)
def submit_case(
    reason: Reason,
    status: Literal["case", "suspect"],
    dataset: Literal["practice", "final"],
    name: str,
    role: str,
    summary: str,
    worth: str,
    transaction_ids: list[str],
    documents: list[CaseDocument],
    reasoning: str,
    hint: str,
    look_alike: str,
    trap: str,
    runtime: ToolRuntime,
    employee_id: str | None = None,
    settle: str | None = None,
) -> str:
    """Put one person forward for the human investigator, as a case file they review.

    You never accuse anyone; the investigator reads this and decides. File a "case" only
    when every item of "Before you present a case" holds; otherwise file a "suspect" and
    say in `settle` which document would decide it. Filing the same person again replaces
    their earlier case file.

    Args:
        reason: Why you are making this call, in one short plain sentence the auditor
            watching can follow, such as 'Present the case against the AP clerk'.
        status: "case" when every check holds, "suspect" when something is still open.
        dataset: The dataset the evidence comes from: practice or final.
        name: The person's full name as it appears in the company's records.
        role: Their job or position, as the records give it.
        summary: What they did, in one line.
        worth: What the case is worth: the amount, the number of entries and the period.
        transaction_ids: The scheme's ledger Entry numbers (not Line IDs), largest first.
        documents: The documents you received that prove it, each with what it shows.
        reasoning: Plain text for the accusation, 50 to 4000 characters: how the documents
            tie this person to it, naming each document and any record file by its path.
        hint: What in the ledger pointed here.
        look_alike: The innocent person whose entries show the same pattern, and what the
            documents show for this person that they do not show for the other.
        trap: The person a hasty reader would blame, and why they are cleared.
        employee_id: Their employee number, or the person ID the ledger prints.
        settle: For a suspect: the transaction ID to request and what it would show.
    """
    problems = []
    if not 2 <= len(name.strip()) <= 120:
        problems.append("name must be 2 to 120 characters")
    if not 1 <= len(transaction_ids) <= 100:
        problems.append(f"transaction_ids must hold 1 to 100 Entry numbers (it has {len(transaction_ids)})")
    if status == "case":
        if not 1 <= len(documents) <= 20:
            problems.append(f"a case cites 1 to 20 documents (it has {len(documents)})")
        if not 50 <= len(reasoning) <= 4000:
            problems.append(f"reasoning must be 50 to 4000 characters (it has {len(reasoning)})")
    elif not settle:
        problems.append("a suspect needs `settle`: the document that would decide it")
    for path in missing_files([d.file_path for d in documents]):
        problems.append(f"no file at {path} in the sandbox: save the document there first, or fix the path")
    if problems:
        return "Not filed. Fix these and file again:\n- " + "\n- ".join(problems)

    chat_id = runtime.config["configurable"]["thread_id"]
    case_id = cases.save(
        chat_id,
        dataset,
        status,
        {
            "name": name.strip(),
            "employee_id": employee_id,
            "role": role,
            "summary": summary,
            "worth": worth,
            "transaction_ids": transaction_ids,
            "documents": [d.model_dump() for d in documents],
            "reasoning": reasoning,
            "hint": hint,
            "look_alike": look_alike,
            "trap": trap,
            "settle": settle,
        },
    )
    kind = "Case" if status == "case" else "Suspect"
    return f"{kind} filed for the investigator (case id {case_id}). Filing {name.strip()} again replaces it."
