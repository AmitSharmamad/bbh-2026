"""The agent: Gemini with the tools in src/tool and the system prompt in instructions.md."""

from pathlib import Path

from dotenv import load_dotenv
from langchain.agents import create_agent
from langchain_google_genai import ChatGoogleGenerativeAI

from .tool import clickhouse, python, rest_api, search_api

load_dotenv()  # GOOGLE_API_KEY and the other secrets live in .env

model = ChatGoogleGenerativeAI(model="gemini-4-carbon", thinking_level="high")

agent = create_agent(
    model=model,
    tools=[python, search_api, rest_api, clickhouse],
    system_prompt=Path(__file__).with_name("instructions.md").read_text(),
)
