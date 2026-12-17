"""工具注册表、执行入口与参数校验（纯本地规则，不含具体工具实现）。"""

from __future__ import annotations

import json
import logging
from collections.abc import Awaitable, Callable, Iterable, Mapping
from dataclasses import dataclass
from typing import Any
from uuid import UUID

from compute import errors
from compute.agent_step.schemas import AgentToolCall, AgentToolResult
from compute.cogito_client import CogitoClient
from compute.config import Settings
from compute.db import Database

logger = logging.getLogger(__name__)

_TOOL_CALL_TYPE = "function"

#: 占位结果的稳定机器码（进 cogito 的日志与审计）。它**不是**错误信封的 `code`：
#: 那次请求本身是成功的（200），只是这一次工具调用没有执行。
AWAITING_APPROVAL_ERROR = "awaiting_approval"

# 可见性的三个字面量，与 cogito 的 `asset` 域取值一一对应。**不在本地做跨字段校验**
# （「RESTRICTED 必须给名单、别的可见性不许给名单」那条规则的真身在 cogito 的审批台账里，
# 落地时也是 cogito 拿台账去写），在这里再抄一遍只会多出一个会漂移的副本。
_PRIVATE = "PRIVATE"
_RESTRICTED = "RESTRICTED"
_PUBLIC = "PUBLIC"
_VISIBILITIES = (_PRIVATE, _RESTRICTED, _PUBLIC)


@dataclass(slots=True)
class WriteBudget:
    """一步之内还剩几次写操作（可变，整步共享一份）。

    为什么需要预算：写记忆是工具面里唯一**没有天然次数上限**的持久副作用（另一个写动作
    「改可见性」一次审批才落地一次），而模型对它没有节制概念——
    给一个「随便写」的工具，它会把「我刚搜了 X」也写成一条记忆，召回时全是噪声。
    预算把「能写」变成「只能写几条」，逼模型自己挑真正值得留下的那一条。

    耗尽后一律回 `ok=false`（而不是向上抛）：模型看到「本步预算用尽」这句话，
    会自己改成合并成一条或直接作答。
    """

    remaining: int

    def take(self) -> bool:
        """有额度就扣一次并返回 true。"""
        if self.remaining <= 0:
            return False
        self.remaining -= 1
        return True


@dataclass(frozen=True, slots=True)
class ToolContext:
    """一次工具调用需要的外部世界。由路由从 app state 组装，工具自己不碰全局。"""

    tenant_id: str
    embed_model: str
    cogito: CogitoClient
    database: Database
    settings: Settings
    #: 写入预算。冻结的是「这个字段不能换人」，`WriteBudget` 自己是可变的（整步共享）。
    memory_writes: WriteBudget
    #: 本次调用是由哪一次人工批准发起的（`/agents/tool-executions` 才有值）。它只对写工具
    #: 有意义：写工具拿它去 cogito 换那一次批准的写令牌，`/agents/steps` 里恒为 `None`。
    approval_id: str | None = None


#: 工具实现：拿到校验过的参数，返回要喂回模型的文本。要表达「这个请求不合法」就
#: `raise errors.invalid_request(...)`；别的错误码会被当成暂时性故障向上抛。
ToolRun = Callable[[ToolContext, Mapping[str, Any]], Awaitable[str]]


@dataclass(frozen=True, slots=True)
class ToolSpec:
    name: str
    description: str
    #: 声明给模型看的 JSON Schema，同时也是 `invoke` 执行的校验规则（见模块文档）。
    parameters: Mapping[str, Any]
    run: ToolRun
    #: 这个工具**必须**先经人工审批才允许执行：`/agents/steps` 里只会得到一条占位结果，
    #: 真正的执行只发生在 cogito 换路径调 `/agents/tool-executions` 时
    #: （见 `invoke` 的 `approved`）。
    requires_approval: bool = False


_SPECS: dict[str, ToolSpec] = {}


def _register(spec: ToolSpec) -> None:
    if spec.name in _SPECS:  # pragma: no cover - 撞名是编码错误，启动时就会炸
        message = f"工具 {spec.name} 重复登记"
        raise ValueError(message)
    _SPECS[spec.name] = spec


def names() -> list[str]:
    """全部已登记的工具名（登记顺序，稳定）。"""
    return list(_SPECS)


def catalog(allowed: Iterable[str]) -> list[dict[str, Any]]:
    """按 OpenAI 线格式生成 `tools[]`，只含 `allowed` 里认识的工具。

    顺序按登记顺序而不是 `allowed` 的传入顺序：模型侧的 prompt 因此对「cogito 换了
    `allowedTools` 的次序」不敏感，幂等载荷同一份就永远命中同一次调用。
    """
    wanted = set(allowed)
    return [
        {
            "type": _TOOL_CALL_TYPE,
            "function": {
                "name": spec.name,
                "description": spec.description,
                "parameters": spec.parameters,
            },
        }
        for name, spec in _SPECS.items()
        if name in wanted
    ]


def unknown(allowed: Iterable[str]) -> list[str]:
    """`allowed` 里我们不认识的名字。

    cogito 拼错工具名要当场报错（400），不能静默漏掉——否则模型拿到一个空工具集，
    会「合理地」编一个答案出来。
    """
    return sorted({name for name in allowed if name not in _SPECS})


def requires_approval(name: str) -> bool:
    """这个工具是否声明了「必须先经人工审批」。

    **不认识的名字返回 false**：调用方必须先做 `unknown()` 判定（先答「有没有这个工具」，
    再答「它要不要审批」），否则一个拼错的工具名会被误判成「不需要审批」。
    """
    spec = _SPECS.get(name)
    return spec is not None and spec.requires_approval


def pending_approval(call: AgentToolCall) -> AgentToolResult:
    """一次需要审批的调用留下的**占位结果**：没执行、没副作用、等人工决定。

    `ok=false` 是「这次调用没有成功」的事实陈述，`awaiting_approval=true` 才是给 cogito 的信号
    （见契约 `AgentToolResult.awaitingApproval`）；`content` 要说清「已在等审批」，
    否则模型看到一条普通的失败会换个参数再试一次——那只会造出第二条待审批记录。
    """
    return AgentToolResult.from_parts(
        tool_call_id=call.id,
        name=call.name,
        ok=False,
        content=(
            f"调用 {call.name} 需要人工审批：**这一步没有执行它**，也没有产生任何写入或改动。"
            "这次调用已经交给人工审批，批准后会由系统补上真实结果，你会在之后的步骤里看到它。"
            "不要在本步重复调用它（重试不会有别的结果），也不要把它当成已经完成；"
            "请改用其它工具，或先给出当前能给的结论。"
        ),
        error=AWAITING_APPROVAL_ERROR,
        awaiting_approval=True,
    )


def refuse(call: AgentToolCall, *, reason: str) -> AgentToolResult:
    """把一次不执行的调用变成失败结果喂回模型。

    `content` 与 `error` 装同样的字：`error` 是给 cogito 日志/审计的机器码，
    `content` 是给模型的白话（模型只读后者）。
    """
    return AgentToolResult.from_parts(
        tool_call_id=call.id,
        name=call.name,
        ok=False,
        content=reason,
        error=errors.ErrorCode.INVALID_REQUEST.value,
    )


async def invoke(
    ctx: ToolContext,
    call: AgentToolCall,
    *,
    allowed: Iterable[str],
    max_chars: int,
    approved: bool = False,
) -> AgentToolResult:
    """执行一次工具调用。**不抛**可预见的失败，一律变成 `ok=false` 的结果（见模块文档）。

    `approved=False`（默认，也是 `/agents/steps` 的调用方式）时，声明了需要审批的工具
    **一行代码都不跑**：不碰数据库、不调 cogito、不扣写预算，只回一条占位结果。
    真正的执行只有 cogito 在人工批准后从 `/agents/tool-executions` 发起（`approved=True`），
    所以「执行」永远只有一个入口，也不会有人在等审批时挂着一个 HTTP 连接。
    """
    allowed_names = set(allowed)
    spec = _SPECS.get(call.name)
    if spec is None:
        return refuse(call, reason=_unknown_tool_message(call.name))
    if call.name not in allowed_names:
        listed = "、".join(sorted(allowed_names)) or "（无）"
        return refuse(
            call,
            reason=(
                f"本步不允许调用 {call.name}；当前可用工具：{listed}。请改用可用工具或直接作答。"
            ),
        )
    if spec.requires_approval and not approved:
        return pending_approval(call)

    try:
        arguments = _parse_arguments(call.arguments)
        _validate(spec.parameters, arguments)
    except errors.ApiError as exc:
        return refuse(call, reason=exc.message)

    try:
        text = await spec.run(ctx, arguments)
    except errors.ApiError as exc:
        if exc.code is not errors.ErrorCode.INVALID_REQUEST:
            # 暂时性故障：向上抛，由 cogito 决定重试整步。重试是安全的——工具的写入
            # 都用确定性主键收敛（见模块文档），重投一步不会写出重复的记忆。
            raise
        logger.info("工具 %s 拒绝了本次调用：%s", call.name, exc.message)
        return refuse(call, reason=exc.message)

    return AgentToolResult.from_parts(
        tool_call_id=call.id,
        name=call.name,
        ok=True,
        content=_truncate(text, max_chars),
    )


def _unknown_tool_message(name: str) -> str:
    listed = "、".join(_SPECS)
    return f"不存在名为 {name} 的工具；可用的工具只有：{listed}。请改用可用工具或直接作答。"


def _parse_arguments(raw: str) -> dict[str, Any]:
    """参数是 JSON 字符串（OpenAI 线格式）。空串等价于 `{}`，其余非对象一律判为参数错。"""
    text = raw.strip() or "{}"
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as exc:
        raise errors.invalid_request(
            f"参数不是合法 JSON（{exc.msg}，第 {exc.lineno} 行第 {exc.colno} 列）：{_preview(raw)}"
        ) from None
    if not isinstance(parsed, dict):
        raise errors.invalid_request(f"参数必须是 JSON 对象，实际是 {_type_label(parsed)}")
    return parsed


def _truncate(text: str, max_chars: int) -> str:
    """结果统一在这里截断：模型看到的东西不能比配置的上限更大。

    保留**头部**而不是尾部：检索片段与文档正文的有用信息都在前面，
    尾部通常是被截断的正文残渣；后面接一句说明，模型才会知道自己看到的不全。
    """
    if len(text) <= max_chars:
        return text
    notice = f"\n\n…（结果被截断，共 {len(text)} 字符，只保留前 {max_chars} 字符）"
    keep = max(max_chars - len(notice), 0)
    return text[:keep] + notice


# --------------------------------------------------------------------------- 参数校验

_STRING = "string"
_INTEGER = "integer"
_ARRAY = "array"


def _validate(schema: Mapping[str, Any], arguments: Mapping[str, Any]) -> None:
    """校验并放行。规则只覆盖工具声明里用到的子集（足够，且没有隐藏语义）。"""
    properties: Mapping[str, Any] = schema.get("properties") or {}
    for name in schema.get("required") or []:
        if name not in arguments:
            raise errors.invalid_request(f"缺少必填参数 {name}；{_parameter_hint(schema)}")
    for name, value in arguments.items():
        rule = properties.get(name)
        if rule is None:
            raise errors.invalid_request(f"不认识的参数 {name}；{_parameter_hint(schema)}")
        _check(f"参数 {name}", rule, value)


def _parameter_hint(schema: Mapping[str, Any]) -> str:
    properties: Mapping[str, Any] = schema.get("properties") or {}
    parts = []
    for name, rule in properties.items():
        suffix = "" if name in (schema.get("required") or []) else "（可选）"
        parts.append(f"{name}{suffix}: {rule.get('description', rule.get('type', 'any'))}")
    return "可用参数——" + "；".join(parts)


def _check(label: str, rule: Mapping[str, Any], value: Any) -> None:
    kind = rule.get("type")
    if kind == _STRING:
        _check_string(label, rule, value)
    elif kind == _INTEGER:
        if isinstance(value, bool) or not isinstance(value, int):
            raise errors.invalid_request(f"{label} 必须是整数，实际是 {_type_label(value)}")
        _check_range(label, rule, value)
    elif kind == _ARRAY:
        if not isinstance(value, list):
            raise errors.invalid_request(f"{label} 必须是数组，实际是 {_type_label(value)}")
        items = rule.get("items")
        if isinstance(items, Mapping):
            for index, item in enumerate(value):
                _check(f"{label}[{index}]", items, item)
    elif kind is not None:  # pragma: no cover - 我们自己的声明不会用到别的类型
        message = f"工具声明里的参数类型 {kind!r} 不受支持（{label}）"
        raise ValueError(message)


def _check_string(label: str, rule: Mapping[str, Any], value: Any) -> None:
    if not isinstance(value, str):
        raise errors.invalid_request(f"{label} 必须是字符串，实际是 {_type_label(value)}")
    choices = rule.get("enum")
    if isinstance(choices, list):
        # 枚举放在类型检查之后：先分清「类型不对」和「取值不在集合里」，模型才知道该怎么改。
        allowed = "、".join(str(choice) for choice in choices)
        if value not in choices:
            raise errors.invalid_request(f"{label} 只能取 {allowed}，实际是 {value!r}")
    minimum = rule.get("minLength")
    if isinstance(minimum, int) and len(value) < minimum:
        raise errors.invalid_request(f"{label} 至少 {minimum} 个字符")
    maximum = rule.get("maxLength")
    if isinstance(maximum, int) and len(value) > maximum:
        raise errors.invalid_request(f"{label} 最多 {maximum} 个字符，实际有 {len(value)} 个")
    if rule.get("format") == "uuid":
        try:
            UUID(value)
        except ValueError:
            raise errors.invalid_request(f"{label} 必须是 UUID 格式，实际是 {value!r}") from None


def _check_range(label: str, rule: Mapping[str, Any], value: int) -> None:
    minimum = rule.get("minimum")
    maximum = rule.get("maximum")
    if isinstance(minimum, int) and value < minimum:
        raise errors.invalid_request(f"{label} 不能小于 {minimum}，实际是 {value}")
    if isinstance(maximum, int) and value > maximum:
        raise errors.invalid_request(f"{label} 不能大于 {maximum}，实际是 {value}")


def _type_label(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "布尔值"
    if isinstance(value, str):
        return "字符串"
    if isinstance(value, int | float):
        return "数字"
    if isinstance(value, list):
        return "数组"
    if isinstance(value, dict):
        return "对象"
    return type(value).__name__


def _preview(raw: str, limit: int = 120) -> str:
    collapsed = " ".join(raw.split())
    return collapsed if len(collapsed) <= limit else collapsed[:limit] + "…"
