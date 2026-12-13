declare namespace MagneticTile {
  namespace Agent {
    /** 会话来源：`subagent` = 子代理派生（有独立 transcript，但不进会话列表） */
    type SessionOrigin = 'main' | 'subagent'

    interface Session {
      id: string
      title: string
      pinned: boolean
      providerID: string | null
      workspaceID: string | null
      createdAt: number
      updatedAt: number
      /** 有未读回复（跑完一轮但用户还没打开过）；对应列 agent_session.unread */
      unread: boolean
      /**
       * 会话来源；对应列 `agent_session.origin`。缺失（老库 / 老载荷）按 `main` 处理。
       *
       * `subagent` 的会话不进左栏、搜索与任务绑定 —— 它只是一次派生的内部工作区，
       * 入口在父对话的子任务卡片上（对齐 VS Code / Codex / Claude Code / Cursor）。
       */
      origin?: SessionOrigin
      /** 子会话的父会话 id；其它会话为 null（缺省同 null） */
      parentID?: string | null
    }

    interface Workspace {
      id: string
      title: string
      icon: string
      color: string
      pinned: boolean
      archivedAt: number | null
      createdAt: number
      updatedAt: number
    }

    interface WorkspaceFolder {
      id: string
      workspaceID: string
      path: string
      sort: number
      createdAt: number
      updatedAt: number
    }

    interface Message {
      id: string
      /** 消息内容：该 `format` 对应适配器 encode 出的不透明字符串 */
      content: string
      /** 上一条消息（assistant-ui 的线程分支靠它串起来）；首条为 null */
      parentID: string | null
      /** 内容格式：`ith/thread-message-like` 等（与 `packages/chat` 的 `LOCAL_FORMAT` 同源） */
      format: string
      sessionID: string
      createdAt: number
      updatedAt: number
    }

    /** 一次模型运行的用量（客户端侧账本；服务端另有网关口径，两者分开算） */
    interface Usage {
      id: string
      /** 运行 id：同一次运行重复写入要能认出是同一条 */
      runID: string
      sessionID: string
      providerID: string | null
      model: string
      inputTokens: number
      outputTokens: number
      totalTokens: number
      createdAt: number
    }

    namespace Communicate {
      interface Params {
        model: Model
        raw?: boolean
        stream?: boolean
        messages: Message[]
      }

      type Identity = 'system' | 'assistant' | 'user' | 'tool'

      type Model = 'qwen3:8b' | 'deepseek-r1:8b'

      interface Message {
        role: Identity
        content: string
        thinking?: string
      }

      interface Response {
        model: Model
        created_at: string
        message: Message
        done: boolean
        done_reason?: string
        total_duration?: number
        load_duration?: number
        prompt_eval_count?: number
        prompt_eval_duration?: number
        eval_count?: number
        eval_duration?: number
      }
    }
  }
}
