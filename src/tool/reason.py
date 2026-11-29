"""The reason argument every tool takes first: why the agent is making this call.

The tools do not use it. It is there so the agent states its purpose before each step,
and so the page can show that purpose as the step's title.
"""

from typing import Annotated

Reason = Annotated[
    str,
    "Why you are making this call, in one short plain sentence the auditor watching can follow, "
    "such as 'Find vendors paid twice for the same invoice'.",
]
