"""资产可见性写入工具（必须人工审批）。"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from compute import errors
from compute.agent_step.tool_registry import (
    _ARRAY,
    _PRIVATE,
    _PUBLIC,
    _RESTRICTED,
    _STRING,
    _VISIBILITIES,
    ToolContext,
)


def _visibility_label(visibility: Any, viewers: Any) -> str:
    """把 cogito 回报的**落地值**说成一句话。名单只报人数：回显一串用户 ID 既没用又会外泄。"""
    if visibility == _PUBLIC:
        return "现在对本租户全部成员可见"
    if visibility == _RESTRICTED:
        count = len(viewers) if isinstance(viewers, list) else 0
        return f"现在只对可见名单上的 {count} 个人可见"
    if visibility == _PRIVATE:
        return "现在是私有的：只有创建者与获得授权的人能看见"
    return f"现在的可见性是 {visibility!r}"  # pragma: no cover - cogito 只回三个字面量



async def _asset_visibility_write(ctx: ToolContext, arguments: Mapping[str, Any]) -> str:
    """按一次人工批准改写一个资产的可见性。

    这个工具存在的方式与其它工具不同：本步调用它时什么也不会发生（`invoke` 会先短路成占位
    结果），只有 cogito 带着审批号从 `/agents/tool-executions` 回来时才真的执行——所以下面这段
    代码是替**批准过的那一次具体调用**跑的，而「那一次」的内容由 cogito 的台账认定。
    """
    if ctx.approval_id is None:
        # 正常路径到不了这里：`invoke` 已经在没有审批时短路成占位结果。挡在这里是为了让
        # 「不小心把写工具的 requires_approval 摘掉」这种改动不至于变成一次真的写入。
        raise errors.invalid_request("改可见性必须先经人工批准，本次调用没有审批凭据，未执行。")

    asset_id = str(arguments["assetID"])
    landed = await ctx.cogito.asset_visibility_write(
        tenant_id=ctx.tenant_id, approval_id=ctx.approval_id, asset_id=asset_id
    )
    # 只信 cogito 回报的落地值，不信模型请求时说的那份：写下去的永远是批准时台账里的参数，
    # 两者不一致时模型必须从这句话里看出差别，否则它会以为自己改成了想要的样子。
    visibility = landed.get("visibility") if isinstance(landed, Mapping) else None
    viewers = landed.get("viewers") if isinstance(landed, Mapping) else None
    return (
        f"资产 {asset_id} 的可见性已按批准的改动生效：{_visibility_label(visibility, viewers)}。"
        "本次改动是本租户可见的持久状态，其它任务与成员都会看到。"
    )

_VISIBILITY_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "assetID": {
            "type": _STRING,
            "format": "uuid",
            "description": "要改可见性的资产 ID",
        },
        "visibility": {
            "type": _STRING,
            "enum": list(_VISIBILITIES),
            "description": (
                "目标可见性：PRIVATE 只有创建者与获得授权的人能看见、"
                "RESTRICTED 只有名单上的人能看见、PUBLIC 本租户全部成员都能看见"
            ),
        },
        "viewers": {
            "type": _ARRAY,
            "items": {"type": _STRING, "format": "uuid"},
            "description": "可见名单（用户 ID）。只有 visibility 是 RESTRICTED 时才允许给",
        },
    },
    "required": ["assetID", "visibility"],
    "additionalProperties": False,
}
