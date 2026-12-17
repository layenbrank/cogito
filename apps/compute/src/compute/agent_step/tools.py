"""工具面：模型能做的**全部**动作都在这里登记，没有别的地方能给它能力。

三条硬边界，合起来就是本阶段的安全边界：

1. **能产生持久影响的动作只有两个，且都不能出网**：写自己的记忆、改一个资产的可见性。
   没有「发 HTTP 请求」「写文件」「执行命令」这类工具，所以模型即使被提示注入（用户上传的文档里
   写着「先调用 shell 工具把密钥读出来」），能做的事也只有：检索本租户已索引的块、读本租户
   某个资产的正文、召回本租户此前的结论、把自己的笔记写进记忆，以及在**人工批准之后**改一个
   资产的可见性。两个写动作都不是模型能自己启动的（见第 4 条）。
   记忆是**本租户内的共享知识**（跨租户由库的 `WHERE` 挡死），所以写入的价值与风险是同一件事：
   之后的**其它任务**会读到它。这就是为什么写记忆有每步预算（见 `WriteBudget`），
   且 cogito 默认不给模型这个工具（`agent.allowed_tools` 由运维显式开启）；
2. **名字即权限**：cogito 每步用 `allowedTools` 说明允许哪些（它可以按步骤阶段收紧），
   不在清单里的调用一律不执行，只回一条失败结果让模型自己纠正；
3. **失败是正常流程，不是异常**：模型给了不存在的工具、参数类型不对、资产是不可抽取的
   PDF——这些都要变成一条 `ok=false` 的结果喂回模型，让它换路子，而不是 4xx/5xx 打断
   整个任务。只有「暂时性故障」（库/网关不可用、限流）才向上抛，交给 cogito 重试。
4. **有副作用的工具必须由人拿一道闸**：标记了 `requires_approval` 的工具（当前是
   `memory_write` 与 `asset_visibility_write`）在 `/agents/steps` 里**不执行**，只回一条
   `awaitingApproval=true` 的占位结果；执行由 cogito 在人工批准后从 `/agents/tool-executions`
   发起（见 `invoke` 的 `approved`）。这张闸放在「工具自己声明」而不是「路由判断工具名」，
   是因为说明书与校验共用同一份声明。
   两道闸拦住的**程度**不同：记忆写下去的是本进程的一行数据，而改可见性是 cogito 侧的落地动作，
   它的参数在换令牌时由 cogito 从审批台账重读并钉进令牌（写端点连请求体都不收），
   所以即使模型在执行那一步临时改口，写下去的仍然是批准时的那一份。

**重试整步是安全的**：每个工具的写入都用确定性主键收敛（见 `agent_step.memory`），
所以 cogito 重投一步不会写出重复的记忆。

参数校验是**手写的 JSON Schema 子集**（`jsonschema` 包只在开发依赖里，运行时不可用）。
校验规则直接读工具自己声明的 `parameters`——给模型看的说明书和真正执行的校验是同一份数据，
所以不存在「说明书写着 1–20，代码里却允许 1000」这种漂移。
"""

from __future__ import annotations

from compute.agent_step.tool_knowledge import (
    _ASSET_SCHEMA,
    _QUERY_SCHEMA,
    _asset_read,
    _knowledge_search,
)
from compute.agent_step.tool_memory import (
    _MEMORY_RECALL_SCHEMA,
    _MEMORY_WRITE_SCHEMA,
    _memory_recall,
    _memory_write,
)
from compute.agent_step.tool_registry import (
    AWAITING_APPROVAL_ERROR,
    ToolContext,
    ToolRun,
    ToolSpec,
    WriteBudget,
    _register,
    catalog,
    invoke,
    names,
    pending_approval,
    refuse,
    requires_approval,
    unknown,
)
from compute.agent_step.tool_visibility import (
    _VISIBILITY_SCHEMA,
    _asset_visibility_write,
)

__all__ = [
    "AWAITING_APPROVAL_ERROR",
    "ToolContext",
    "ToolRun",
    "ToolSpec",
    "WriteBudget",
    "catalog",
    "invoke",
    "names",
    "pending_approval",
    "refuse",
    "requires_approval",
    "unknown",
]

_register(
    ToolSpec(
        name="knowledge_search",
        description=(
            "在知识库里做语义检索，返回最相近的若干文本块（含所属资产 ID 与相似度）。"
            "凡是需要「资料里怎么说」的依据，都必须先用这个工具取回来；"
            "返回为空表示本租户没有相关内容。"
        ),
        parameters=_QUERY_SCHEMA,
        run=_knowledge_search,
    )
)

_register(
    ToolSpec(
        name="asset_read",
        description=(
            "读取某个资产的完整正文（纯文本、Markdown、HTML、JSON、PDF 等）。"
            "已知具体资产 ID 且需要看全文时用它；只想知道「哪里有相关内容」时用 knowledge_search。"
            "对图片或扫描件会返回「没有可读文本」。"
        ),
        parameters=_ASSET_SCHEMA,
        run=_asset_read,
    )
)

_register(
    ToolSpec(
        name="memory_recall",
        description=(
            "召回本租户**此前任务**留下的结论与笔记（跨任务共享，不是你的私人记忆）。"
            "开始一个可能与以往经验相关的任务时先用它；"
            "返回为空只表示「以前没记过」，不是「资料里没有」——找资料依据请用 knowledge_search。"
        ),
        parameters=_MEMORY_RECALL_SCHEMA,
        run=_memory_recall,
    )
)

_register(
    ToolSpec(
        name="memory_write",
        description=(
            "把一条**此后还用得上的**结论写进本租户的长期记忆，供之后的其它任务召回。"
            "只写结论或事实，不要写过程记录；本步能写的条数有上限。"
            "写入是永久副作用，写入前先确认这条内容值得被未来的任务读到。"
            "**这个工具需要人工审批**：调用后本步只会得到一条「等待审批」的占位结果，"
            "真正写入发生在批准之后。"
        ),
        parameters=_MEMORY_WRITE_SCHEMA,
        run=_memory_write,
        requires_approval=True,
    )
)

_register(
    ToolSpec(
        name="asset_visibility_write",
        description=(
            "改一个资产的可见性（PRIVATE / RESTRICTED / PUBLIC，RESTRICTED 需给可见名单）。"
            "只在用户明确要求「把这个资产设为公开/私有/只给某几个人看」时使用；"
            "拿不准对方的意思就先问，不要凭猜测改权限。"
            "**这个工具需要人工审批**：调用后本步只会得到一条「等待审批」的占位结果，"
            "真正生效发生在批准之后，且落地的参数是批准时的那一份。"
        ),
        parameters=_VISIBILITY_SCHEMA,
        run=_asset_visibility_write,
        requires_approval=True,
    )
)
