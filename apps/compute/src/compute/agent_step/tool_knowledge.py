"""知识库检索 / 资产读取工具。"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from compute import errors
from compute.agent_step.tool_registry import _INTEGER, _STRING, ToolContext
from compute.db import DatabaseUnavailableError
from compute.rag_ingest import extract
from compute.rag_ingest.search import find as search_find


async def _knowledge_search(ctx: ToolContext, arguments: Mapping[str, Any]) -> str:
    """把查询嵌成向量后在**本租户**已索引的块里找最相近的几块。"""
    query = str(arguments["query"])
    top_k = int(arguments.get("topK", 5))

    try:
        async with ctx.database.acquire() as connection:
            hits = await search_find(
                connection,
                ctx.cogito,
                tenant_id=ctx.tenant_id,
                model=ctx.embed_model,
                query=query,
                top_k=top_k,
                batch_size=ctx.settings.embed_batch_size,
                query_prefix=ctx.settings.embed_query_prefix,
            )
    except DatabaseUnavailableError as exc:
        raise errors.dependency_unavailable(str(exc)) from exc

    if not hits:
        # 空集不是失败：本租户压根没索引过内容（或模型不匹配）。明说「没有依据」，
        # 模型才有机会回答「资料里没有」，而不是顺手编一个。
        return (
            f"没有检索到与「{query}」相关的片段：本租户在模型 {ctx.embed_model} 下"
            "没有已索引的内容，或没有相近的块。请据此说明资料不足，不要自行编造内容。"
        )

    blocks = [
        f"[{index}] 资产 {hit.asset_id}（第 {hit.ordinal} 块，相似度 {hit.score:.4f}）\n{hit.text}"
        for index, hit in enumerate(hits, start=1)
    ]
    return "\n\n".join(blocks)



async def _asset_read(ctx: ToolContext, arguments: Mapping[str, Any]) -> str:
    """读一个资产的正文（走 cogito 的内容端点，MIME 以响应头为准）。"""
    asset_id = str(arguments["assetID"])
    content = await ctx.cogito.asset_content(
        tenant_id=ctx.tenant_id,
        asset_id=asset_id,
        max_bytes=ctx.settings.asset_max_bytes,
    )
    # `mime` 用响应头而不是调用方声明：抽取器选错会得到乱码而不是一个明确的错误。
    extracted = extract.extract(content.data, mime=content.mime, name=asset_id)
    if not extracted.text.strip():
        return f"资产 {asset_id}（{content.mime}）抽取后没有可读文本，可能是空文件或扫描件。"
    return f"资产 {asset_id} 的正文（MIME {content.mime}）：\n\n{extracted.text}"

_QUERY_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "query": {
            "type": _STRING,
            "minLength": 1,
            "description": "检索用的自然语言问题或关键词，用中文或原文的语种都可以",
        },
        "topK": {
            "type": _INTEGER,
            "minimum": 1,
            "maximum": 20,
            "description": "最多返回几块，默认 5",
        },
    },
    "required": ["query"],
    "additionalProperties": False,
}

_ASSET_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "assetID": {
            "type": _STRING,
            "format": "uuid",
            "description": "要读的资产 ID（知识库检索结果里给出的那个）",
        },
    },
    "required": ["assetID"],
    "additionalProperties": False,
}
