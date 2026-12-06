"""
Example: Using standard OpenAI Python SDK through Glassbox Proxy.

Install: pip install openai
Run:     OPENAI_API_KEY=sk-... python examples/python-agent.py
"""
import os
import uuid
from openai import OpenAI

session_id = f"sess_py_{uuid.uuid4().hex[:8]}"

client = OpenAI(
    api_key=os.environ.get("OPENAI_API_KEY", "sk-demo"),
    base_url=os.environ.get("GLASSBOX_BASE_URL", "http://127.0.0.1:4318/v1"),
    default_headers={
        "x-glassbox-session": session_id,
        "x-glassbox-agent": "python-rag-worker",
        "x-glassbox-tags": "python,rag",
    },
)

resp = client.chat.completions.create(
    model="gpt-4o-mini",
    messages=[
        {"role": "system", "content": "Answer concisely."},
        {"role": "user", "content": "What is deterministic cassette replay?"},
    ],
)

print(resp.choices[0].message.content)
