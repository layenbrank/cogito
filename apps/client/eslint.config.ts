import eslint from '@eslint/js'
import ith from '@cogito/eslint-plugin'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import { defineConfig, globalIgnores } from 'eslint/config'
import globals from 'globals'
import tseslint from 'typescript-eslint'
import { fileURLToPath } from 'node:url'

const ROOT_DIR = fileURLToPath(new URL('.', import.meta.url))

/**
 * Client ESLint：type-checked + projectService，与 tsconfig.app / tsconfig.node 对齐。
 * 打包闸门（build:core）只拦 error；存量 unsafe/React Compiler 类规则降为 warn，二期再收紧。
 */
export default defineConfig(
  globalIgnores([
    'src/components/tiptap-ui/**',
    'src/components/tiptap-node/**',
    'src/components/tiptap-ui-primitive/**',
    '**/dist/**',
    '**/dist-ssr/**',
    '**/coverage/**',
    '**/node_modules/**',
    '**/src-tauri/**',
    'chunks.log',
    // 一次性重构脚手架（split 脚本）不进 lint：plain JS，也没有 TS project
    'scripts/**/*.mjs',
    // 根目录工具配置多为 plain JS，不参与 type-checked 规则
    '*.config.js',
    '*.config.cjs',
    '*.config.mjs',
    'postcss.config.*',
    // Tailwind/bump 工具文件：大量 plugin API any，不进打包闸门
    'tailwind.config.ts',
    'bump.client.ts'
  ]),
  eslint.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  reactHooks.configs.flat['recommended-latest'],
  reactRefresh.configs.recommended,
  reactRefresh.configs.vite,
  {
    name: 'client/typescript',
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      parser: tseslint.parser,
      globals: {
        ...globals.browser
      },
      parserOptions: {
        ecmaVersion: 2025,
        sourceType: 'module',
        projectService: true,
        tsconfigRootDir: ROOT_DIR
      }
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin
    },
    rules: {
      'no-var': 'error',
      eqeqeq: 'error',
      'no-unused-vars': 'off',

      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-namespace': 'off',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/consistent-type-imports': [
        'error',
        {
          prefer: 'type-imports',
          fixStyle: 'separate-type-imports'
        }
      ],
      /* React 事件/props 常写 async handler，关闭 attributes 上的 Promise 误报 */
      '@typescript-eslint/no-misused-promises': [
        'error',
        {
          checksVoidReturn: {
            attributes: false
          }
        }
      ],
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_'
        }
      ],

      /* ── 打包闸门：存量噪声降为 warn（二期再升 error） ── */
      '@typescript-eslint/unbound-method': 'warn',
      '@typescript-eslint/no-unsafe-return': 'warn',
      '@typescript-eslint/no-unsafe-assignment': 'warn',
      '@typescript-eslint/no-unsafe-member-access': 'warn',
      '@typescript-eslint/no-unsafe-call': 'warn',
      '@typescript-eslint/no-unsafe-argument': 'warn',
      '@typescript-eslint/no-unnecessary-type-assertion': 'warn',
      '@typescript-eslint/no-redundant-type-constituents': 'warn',
      '@typescript-eslint/require-await': 'warn',
      '@typescript-eslint/no-base-to-string': 'warn',
      '@typescript-eslint/prefer-promise-reject-errors': 'warn',
      'react-refresh/only-export-components': 'off',
      /*
       * react-hooks 的 refs / immutability / set-state-in-effect 是 eslint-plugin-react-hooks v7
       * 的 React Compiler 规则，对项目里这几类常规写法误报 / 过度严格：
       * 1) 把 ref / 回调透传给子组件（`ref={props.someRef}`、`onMove={props.handler}`）——
       *    规则只要 props 里有一个 ref，就把它当成「render 中读 ref」逐项报；
       * 2) 写 ref 的 current（`props.stepBackRef.current = fn`）被当成「修改 props」；
       * 3) effect 里同步 setState（加载态切 `pending = true`、外部条件驱动本地展开 / 重置）
       *    是受控 + 非受控混合的必要写法，规则建议的替代方案反而牺牲可读性。
       * 三者都不影响运行时正确性，故统一关闭；待 React Compiler 正式版稳定后与 purity
       * 一起重新评估（项目约定「二期再收紧」）。
       */
      'react-hooks/refs': 'off',
      'react-hooks/immutability': 'off',
      'react-hooks/set-state-in-effect': 'off',
      'react-hooks/purity': 'warn'
    }
  },
  {
    name: 'client/node-tooling',
    files: [
      'vite.config.*',
      'vite.chunk.*',
      'vitest.config.*',
      'playwright.config.*',
      'eslint.config.*',
      'doctor.config.*',
      'scripts/**/*.{ts,mts}'
    ],
    languageOptions: {
      globals: {
        ...globals.node
      }
    }
  },
  {
    // 放在最后：catch 一律不许静默吃掉（throw 出去，或至少输出一次）。
    // 与 studio 一致，全域 error —— 存量已清完，不再分档。
    name: 'client/catch-must-report',
    files: ['**/*.{ts,tsx,mts,cts}'],
    plugins: { ith },
    rules: {
      'ith/catch-must-report': 'error',
      'ith/no-scrollbar-width-thin': 'error'
    }
  },
  {
    name: 'client/banned-globals',
    files: ['src/**/*.{ts,tsx}'],
    ignores: [
      'src/**/*.{test,spec}.{ts,tsx}',
      'src/__test__/**',
      // 知识库偏好仍用 localStorage；迁移到 @/features/persist 前豁免
      'src/views/knowledge/**',
      'src/features/knowledge/**'
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "BinaryExpression[operator='in'][left.value='__TAURI_INTERNALS__'], BinaryExpression[operator='in'][left.value='__TAURI__']",
          message:
            '禁止探测 Tauri 运行时：客户端只跑在 Tauri 里，非 Tauri 分支是死代码。IPC 能力判断用 canUseTauriIpc()。'
        },
        {
          selector: "MemberExpression[object.name='window'][property.name='__TAURI__']",
          message: '禁止直接摸 window.__TAURI__：命令一律走 src/apis，窗口信息走 @tauri-apps/api。'
        },
        {
          selector:
            "CallExpression[callee.object.name='localStorage'][callee.property.name=/^(get|set|remove)Item$/]",
          message:
            '禁止业务路径使用 localStorage；非密偏好走 @/features/persist，密钥走 secrets/Keyring。'
        },
        {
          selector:
            "CallExpression[callee.object.name='sessionStorage'][callee.property.name=/^(get|set|remove)Item$/]",
          message:
            '禁止业务路径使用 sessionStorage；JWT 走 OS Keyring + 内存 cache（@/features/persist/secrets）。'
        }
      ]
    }
  },
  {
    // 领域层不得反向依赖页面。存量违规在批次 B 清掉；规则保持 error。
    name: 'client/agent-no-views',
    files: ['src/features/agent/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@/views', '@/views/*', '@/views/**'],
              message:
                'features/agent 不得引用 @/views。展示放在 features/agent/present，wiki 配置放在 features/knowledge（批次 B）。'
            }
          ]
        }
      ]
    }
  },
  {
    // 视图不得直接打 Tauri。IPC 留在 features 的 port / tool-ipc（批次 E）。
    name: 'client/agent-view-no-tauri',
    files: ['src/views/agent/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@tauri-apps/api', '@tauri-apps/api/*', '@tauri-apps/api/**'],
              message:
                'views/agent 不得直接引用 @tauri-apps/api。invoke / listen / convertFileSrc / join 下沉到 features（批次 E）。'
            }
          ]
        }
      ]
    }
  },
  {
    // service 层是业务层：不做 IO、不碰 UI 运行时。存量违规在 B2/B3 清掉，
    // 先以 warn 进 IDE；真正的门禁是 `scripts/check/layers.ts`（只减不增）。
    name: 'client/agent-service-boundaries',
    files: ['src/features/agent/**/service/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'warn',
        {
          patterns: [
            {
              group: [
                '@tauri-apps/api',
                '@tauri-apps/api/*',
                '@tauri-apps/plugin-*',
                '@/views',
                '@/views/*'
              ],
              message:
                'service 层不做 IO / 不碰视图：Tauri 调用放 repository，展示放 views（批次 B2/B3）。'
            },
            {
              group: ['react', 'react-dom', 'zustand'],
              message: 'service 层不得依赖 UI 运行时；状态容器放 store / runtime。'
            }
          ]
        }
      ]
    }
  },
  {
    // 端口层只做适配，不允许反向引用页面。
    name: 'client/agent-port-no-views',
    files: ['src/features/agent/port/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@/views', '@/views/*', '@/views/**'],
              message: 'port 层不得引用 views。'
            }
          ]
        }
      ]
    }
  },
  {
    // 测试代码里的 async generator / mock 常无真实异步等待（async 只是为了产出
    // AsyncGenerator）：require-await 只对业务代码有意义，在这里关掉而不是到处 disable。
    name: 'client/tests',
    files: ['**/*.{test,spec}.{ts,tsx}', 'src/__test__/**'],
    rules: {
      '@typescript-eslint/require-await': 'off'
    }
  }
)
