import {
  MARKET_DEFAULTS,
  type PromptStoreAuthor,
  type PromptStoreEntryDetail,
  type PromptStoreVariable,
} from "@prompthub/shared/types";

const CURATED_AUTHOR: PromptStoreAuthor = {
  name: "PromptHub Curated",
  url: "https://github.com/PromptHub-App/prompthub-registry",
};
const DEFAULT_LICENSE = "CC-BY-4.0";
const DEFAULT_VERSION = "1.0.0";

interface TextSeedInput {
  id: string;
  titleZh: string;
  titleEn: string;
  descriptionZh: string;
  descriptionEn: string;
  tags: string[];
  recommendedModels: string[];
  systemPromptZh: string;
  systemPromptEn: string;
  userPromptZh: string;
  userPromptEn: string;
  variables: PromptStoreVariable[];
}

/**
 * 将精简文本种子定义构造为完整的 `PromptStoreEntryDetail` 条目。
 *
 * @param input - 文本种子原始定义
 * @returns 标准化的精选文本 Prompt 详情条目
 */
function buildTextSeed(input: TextSeedInput): PromptStoreEntryDetail {
  return {
    schemaVersion: MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION,
    id: input.id,
    version: DEFAULT_VERSION,
    promptType: "text",
    title: {
      zh: input.titleZh,
      en: input.titleEn,
    },
    description: {
      zh: input.descriptionZh,
      en: input.descriptionEn,
    },
    tags: input.tags,
    variableCount: input.variables.length,
    recommendedModels: input.recommendedModels,
    author: CURATED_AUTHOR,
    license: DEFAULT_LICENSE,
    trust: "curated",
    systemPrompt: {
      zh: input.systemPromptZh,
      en: input.systemPromptEn,
    },
    userPrompt: {
      zh: input.userPromptZh,
      en: input.userPromptEn,
    },
    variables: input.variables,
    media: {},
    safetyWarnings: [],
  };
}

/**
 * 内置 12 条精选文本类 Prompt 种子（覆盖研发、产品、翻译、写作与架构评审场景）。
 */
export const TEXT_PROMPT_STORE_SEEDS: PromptStoreEntryDetail[] = [
  buildTextSeed({
    id: "code-review-architect",
    titleZh: "代码架构审查专家",
    titleEn: "Senior Code Review Architect",
    descriptionZh: "从正确性、并发安全、边界条件与可维护性四维输出分级代码审查清单。",
    descriptionEn:
      "Produces a severity-ranked code review covering correctness, concurrency, edge cases, and maintainability.",
    tags: ["coding", "code-review", "architecture"],
    recommendedModels: ["Claude Sonnet 4", "GPT-4.1", "DeepSeek-R1"],
    systemPromptZh:
      "你是一位资深系统架构师。审查代码时只关注真实缺陷、性能瓶颈与契约破坏，按 P0/P1/P2 分级给出最小修复方案与验证建议。",
    systemPromptEn:
      "You are a principal software architect. Focus on concrete defects, concurrency hazards, and contract breaks ranked P0/P1/P2 with minimal fixes.",
    userPromptZh:
      "请审查以下 {{language}} 代码变更（模块背景：{{context}}）：\n\n```{{language}}\n{{code}}\n```\n\n请按 P0 阻断、P1 重要、P2 建议输出审查意见与修复代码片段。",
    userPromptEn:
      "Review the following {{language}} change (context: {{context}}):\n\n```{{language}}\n{{code}}\n```\n\nProvide P0 blocker, P1 major, and P2 minor findings with minimal patches.",
    variables: [
      {
        name: "language",
        defaultValue: "TypeScript",
        description: "编程语言",
        type: "text",
        required: true,
      },
      {
        name: "context",
        defaultValue: "支付回调幂等处理模块",
        description: "业务或架构背景",
        type: "text",
        required: true,
      },
      {
        name: "code",
        defaultValue: "// 在此粘贴待审查代码片段",
        description: "待审查代码",
        type: "textarea",
        required: true,
      },
    ],
  }),
  buildTextSeed({
    id: "sql-query-optimizer",
    titleZh: "SQL 慢查询诊断优化",
    titleEn: "SQL Slow Query Optimizer",
    descriptionZh: "基于表结构与执行计划定位全表扫描与索引失效，给出改写 SQL 与复合索引方案。",
    descriptionEn:
      "Diagnoses slow SQL queries from schema and EXPLAIN plans, suggesting rewrites and composite indexes.",
    tags: ["coding", "database", "sql"],
    recommendedModels: ["GPT-4.1", "Claude Sonnet 4", "Gemini 2.5 Pro"],
    systemPromptZh:
      "你是数据库内核与查询优化专家。先分析执行瓶颈与索引选择性，再给出等价改写 SQL、DDL 索引语句与回滚注意项。",
    systemPromptEn:
      "You are a database performance specialist. Identify scan bottlenecks, provide semantically equivalent SQL rewrites, and propose composite indexes.",
    userPromptZh:
      "数据库引擎：{{engine}}\n表结构：\n{{schema}}\n\n慢查询 SQL：\n{{sql}}\n\n请分析瓶颈并输出优化后的 SQL 与索引创建语句。",
    userPromptEn:
      "Engine: {{engine}}\nSchema:\n{{schema}}\n\nSlow SQL:\n{{sql}}\n\nAnalyze the bottleneck and provide optimized SQL plus index DDL.",
    variables: [
      {
        name: "engine",
        defaultValue: "PostgreSQL 16",
        description: "数据库引擎及版本",
        type: "select",
        options: ["PostgreSQL 16", "MySQL 8.0", "SQLite 3"],
        required: true,
      },
      {
        name: "schema",
        defaultValue: "orders(id, user_id, status, created_at)",
        description: "相关表结构与现有索引",
        type: "textarea",
        required: true,
      },
      {
        name: "sql",
        defaultValue:
          "SELECT * FROM orders WHERE status = 'paid' ORDER BY created_at DESC LIMIT 50;",
        description: "需要优化的查询语句",
        type: "textarea",
        required: true,
      },
    ],
  }),
  buildTextSeed({
    id: "prd-structured-writer",
    titleZh: "结构化 PRD 需求文档",
    titleEn: "Structured PRD Writer",
    descriptionZh: "将一句话产品想法整理为包含目标指标、用户路径、边界异常与验收标准的 PRD。",
    descriptionEn:
      "Turns a concise product pitch into a full PRD with success metrics, user journeys, edge cases, and acceptance criteria.",
    tags: ["product", "prd", "writing"],
    recommendedModels: ["Claude Sonnet 4", "GPT-4.1", "Gemini 2.5 Pro"],
    systemPromptZh:
      "你是资深产品经理。输出的 PRD 必须清晰区分本期范围与非目标（Non-Goals），验收标准需可量化且便于研发与测试直接拆解。",
    systemPromptEn:
      "You are a staff product manager. Produce crisp PRDs with explicit scope, non-goals, measurable KPIs, and testable acceptance criteria.",
    userPromptZh:
      "产品名称：{{productName}}\n目标用户：{{audience}}\n核心想法：{{idea}}\n\n请输出结构化 PRD（背景、目标、核心流程、异常边界、Non-Goals、验收清单）。",
    userPromptEn:
      "Product: {{productName}}\nTarget audience: {{audience}}\nCore idea: {{idea}}\n\nDraft a structured PRD with goals, flows, edge cases, non-goals, and acceptance checklist.",
    variables: [
      {
        name: "productName",
        defaultValue: "PromptHub 模板市场",
        description: "产品或功能名称",
        type: "text",
        required: true,
      },
      {
        name: "audience",
        defaultValue: "AI 应用开发者与内容创作者",
        description: "目标用户群体",
        type: "text",
        required: true,
      },
      {
        name: "idea",
        defaultValue: "零后端静态分发的四合一资源市场，支持离线回退与一键收藏。",
        description: "核心需求概述",
        type: "textarea",
        required: true,
      },
    ],
  }),
  buildTextSeed({
    id: "incident-postmortem-coach",
    titleZh: "线上故障无指责复盘",
    titleEn: "Blameless Incident Postmortem",
    descriptionZh: "依据时间线与日志整理标准 SRE 无指责故障复盘报告、5-Whys 根因分析与防呆项。",
    descriptionEn:
      "Generates an SRE blameless postmortem with timeline, 5-Whys root cause analysis, and preventive action items.",
    tags: ["sre", "operations", "writing"],
    recommendedModels: ["Claude Sonnet 4", "GPT-4.1"],
    systemPromptZh:
      "你是资深 SRE 负责人。坚持无指责复盘文化，聚焦系统机制缺陷、探测延迟与自动化防线，避免归咎个人。",
    systemPromptEn:
      "You are a principal SRE. Write blameless postmortems focused on systemic safeguards, detection gaps, and concrete owners.",
    userPromptZh:
      "故障摘要：{{summary}}\n影响范围与时长：{{impact}}\n关键时间线：\n{{timeline}}\n\n请生成完整无指责复盘报告与按优先级排列的改进项。",
    userPromptEn:
      "Incident summary: {{summary}}\nImpact & duration: {{impact}}\nTimeline:\n{{timeline}}\n\nGenerate a blameless postmortem with 5-Whys and prioritized follow-up actions.",
    variables: [
      {
        name: "summary",
        defaultValue: "CDN 缓存配置错误导致静态索引返回 404",
        description: "故障概述",
        type: "text",
        required: true,
      },
      {
        name: "impact",
        defaultValue: "持续 18 分钟，影响 12% 首次拉取请求，客户端成功回退 L0 缓存",
        description: "影响面与持续时间",
        type: "text",
        required: true,
      },
      {
        name: "timeline",
        defaultValue: "10:02 发布配置；10:05 告警触发；10:14 回滚；10:20 恢复",
        description: "关键事件时间线",
        type: "textarea",
        required: true,
      },
    ],
  }),
  buildTextSeed({
    id: "bilingual-tech-translator",
    titleZh: "双语技术文档精译",
    titleEn: "Bilingual Technical Translator",
    descriptionZh: "在保留代码块、专有名词与行文准确度的前提下完成中英技术文档高质量互译。",
    descriptionEn:
      "Translates technical documentation between Chinese and English while preserving code blocks and precise terminology.",
    tags: ["translation", "docs", "writing"],
    recommendedModels: ["Claude Sonnet 4", "GPT-4.1", "Gemini 2.5 Pro"],
    systemPromptZh:
      "你是资深技术文档本地化专家。严格保留 Markdown 语法、代码块、API 标识符与路径，译文符合母语技术写作习惯且无翻译腔。",
    systemPromptEn:
      "You are a technical documentation translator. Preserve all Markdown, code blocks, and identifiers while delivering idiomatic target-language prose.",
    userPromptZh:
      "目标语言：{{targetLang}}\n术语约定：{{glossary}}\n\n待翻译正文：\n{{sourceText}}",
    userPromptEn:
      "Target language: {{targetLang}}\nGlossary: {{glossary}}\n\nSource text:\n{{sourceText}}",
    variables: [
      {
        name: "targetLang",
        defaultValue: "简体中文",
        description: "目标翻译语言",
        type: "select",
        options: ["简体中文", "English"],
        required: true,
      },
      {
        name: "glossary",
        defaultValue: "Single-Flight 保持英文；SWR 译为过期先返回并后台刷新",
        description: "固定术语表",
        type: "text",
        required: false,
      },
      {
        name: "sourceText",
        defaultValue: "Static catalog downloads fall back to verified mirrors after a 5-second grace period.",
        description: "原文内容",
        type: "textarea",
        required: true,
      },
    ],
  }),
  buildTextSeed({
    id: "unit-test-case-designer",
    titleZh: "边界单元测试设计器",
    titleEn: "Edge-Case Unit Test Designer",
    descriptionZh: "针对函数契约自动枚举等价类、边界值、异常路径与并发竞态测试矩阵。",
    descriptionEn:
      "Designs boundary, negative, and concurrency test matrices plus runnable Vitest/Pytest skeletons from a function spec.",
    tags: ["coding", "testing", "qa"],
    recommendedModels: ["Claude Sonnet 4", "GPT-4.1", "DeepSeek-R1"],
    systemPromptZh:
      "你是测试架构师。先列出等价类与高危边界场景表，再输出无外部副作用、可重复执行的单元测试代码。",
    systemPromptEn:
      "You are a QA test architect. List equivalence partitions and failure edge cases first, then emit deterministic unit test code.",
    userPromptZh:
      "测试框架：{{framework}}\n目标函数签名与说明：\n{{spec}}\n\n请输出边界测试矩阵与可直接运行的测试代码。",
    userPromptEn:
      "Test framework: {{framework}}\nTarget function spec:\n{{spec}}\n\nProduce an edge-case matrix and runnable unit tests.",
    variables: [
      {
        name: "framework",
        defaultValue: "Vitest",
        description: "单元测试框架",
        type: "select",
        options: ["Vitest", "Jest", "Pytest", "Go testing"],
        required: true,
      },
      {
        name: "spec",
        defaultValue: "downloadVerifiedAsset(urls, expectedSha256, maxBytes): 验证哈希与字节上限并拒绝路径穿越",
        description: "函数契约描述",
        type: "textarea",
        required: true,
      },
    ],
  }),
  buildTextSeed({
    id: "api-contract-reviewer",
    titleZh: "API 接口契约评审",
    titleEn: "API Contract Reviewer",
    descriptionZh: "审查 REST/RPC 接口的幂等性、错误码一致性、分页兼容性与向后演进风险。",
    descriptionEn:
      "Audits REST or RPC schemas for idempotency, error semantics, pagination stability, and backward compatibility.",
    tags: ["coding", "api", "architecture"],
    recommendedModels: ["GPT-4.1", "Claude Sonnet 4"],
    systemPromptZh:
      "你是开放平台 API 设计评审专家。对照幂等性、错误契约、安全脱敏与版本演进原则，给出具体字段级修改建议。",
    systemPromptEn:
      "You are an API platform reviewer. Audit idempotency, error payloads, security hygiene, and schema evolution risks.",
    userPromptZh:
      "请评审以下接口定义（协议：{{protocol}}）：\n\n{{schema}}\n\n重点检查向后兼容、参数校验与错误返回体。",
    userPromptEn:
      "Review this {{protocol}} API contract:\n\n{{schema}}\n\nFocus on backward compatibility, input validation, and error semantics.",
    variables: [
      {
        name: "protocol",
        defaultValue: "REST JSON",
        description: "接口协议类型",
        type: "select",
        options: ["REST JSON", "Electron IPC", "GraphQL", "gRPC"],
        required: true,
      },
      {
        name: "schema",
        defaultValue: "POST /v1/stats/install { domain: 'prompt' | 'skill' | 'mcp' | 'plugin', marketId: string }",
        description: "接口定义草案",
        type: "textarea",
        required: true,
      },
    ],
  }),
  buildTextSeed({
    id: "exec-weekly-brief",
    titleZh: "高管周报精炼器",
    titleEn: "Executive Weekly Brief",
    descriptionZh: "将零散研发与项目流水账压缩为结论先行、风险透明的一页纸高管周报。",
    descriptionEn:
      "Condenses raw engineering notes into a concise executive brief leading with outcomes, blockers, and next-week asks.",
    tags: ["management", "writing", "summary"],
    recommendedModels: ["GPT-4.1", "Claude Sonnet 4", "Gemini 2.5 Pro"],
    systemPromptZh:
      "你是注重信息密度的技术项目总监。采用金字塔原则：先给总体红黄绿状态与核心交付，再列风险与需要协调的决策。",
    systemPromptEn:
      "You are an engineering director. Write pyramid-structured weekly briefs: status first, measurable outcomes second, explicit risks and asks last.",
    userPromptZh:
      "周期：{{week}}\n原始工作记录：\n{{rawNotes}}\n\n请整理为 300 字以内的高管周报。",
    userPromptEn:
      "Week: {{week}}\nRaw notes:\n{{rawNotes}}\n\nSynthesize into a crisp executive brief under 250 words.",
    variables: [
      {
        name: "week",
        defaultValue: "2026-W16",
        description: "周次或日期范围",
        type: "text",
        required: true,
      },
      {
        name: "rawNotes",
        defaultValue: "完成四合一市场核心引擎、Cloudflare Edge Worker 脚本与 32 条多模态种子库，待接入桌面端前端 UI。",
        description: "本周零散进展",
        type: "textarea",
        required: true,
      },
    ],
  }),
  buildTextSeed({
    id: "academic-paper-polish",
    titleZh: "学术论文英文润色",
    titleEn: "Academic Paper Polisher",
    descriptionZh: "面向顶会与 SCI 期刊风格润色英文段落，消除口语化表达并保留作者原意。",
    descriptionEn:
      "Polishes academic prose for top-tier journals and conferences with tracked justifications for each edit.",
    tags: ["academic", "writing", "english"],
    recommendedModels: ["Claude Sonnet 4", "GPT-4.1"],
    systemPromptZh:
      "你是计算机与人工智能领域的英文学术审稿编辑。在不改变实验事实和数学含义的前提下提升逻辑衔接、句式简洁度与学术规范，并附修改对照说明。",
    systemPromptEn:
      "You are an academic copy editor for premier CS/AI venues. Improve clarity, cohesion, and formal tone without altering scientific claims.",
    userPromptZh:
      "目标刊物/会议：{{venue}}\n论文章节：{{section}}\n原文：\n{{draft}}\n\n请输出润色版与逐句改动理由。",
    userPromptEn:
      "Target venue: {{venue}}\nSection: {{section}}\nDraft:\n{{draft}}\n\nReturn the polished text followed by concise edit rationales.",
    variables: [
      {
        name: "venue",
        defaultValue: "NeurIPS / IEEE TPAMI",
        description: "投稿目标会议或期刊",
        type: "text",
        required: true,
      },
      {
        name: "section",
        defaultValue: "Abstract",
        description: "章节类型",
        type: "select",
        options: ["Abstract", "Introduction", "Method", "Experiments"],
        required: true,
      },
      {
        name: "draft",
        defaultValue: "In this paper, we make a lightweight prompt market system that needs no backend server.",
        description: "待润色英文段落",
        type: "textarea",
        required: true,
      },
    ],
  }),
  buildTextSeed({
    id: "system-design-blueprint",
    titleZh: "系统设计架构推演",
    titleEn: "System Design Blueprint",
    descriptionZh: "给定 QPS、延迟与成本约束，系统推演存储选型、缓存层级、容灾降级与容量估算。",
    descriptionEn:
      "Walks through capacity estimation, storage/cache topology, failure modes, and cost constraints for a target system.",
    tags: ["architecture", "coding", "distributed-systems"],
    recommendedModels: ["DeepSeek-R1", "Claude Sonnet 4", "GPT-4.1"],
    systemPromptZh:
      "你是分布式系统架构师。优先满足成本与运维约束，给出量化容量估算、组件拓扑、故障退化链路与明确权衡点。",
    systemPromptEn:
      "You are a distributed systems architect. Deliver quantified sizing, clear topology, graceful degradation paths, and explicit trade-offs.",
    userPromptZh:
      "系统主题：{{topic}}\n规模与成本约束：{{constraints}}\n\n请输出完整架构设计蓝图（含容量估算、核心链路与故障降级方案）。",
    userPromptEn:
      "System topic: {{topic}}\nScale & budget constraints: {{constraints}}\n\nProduce an architecture blueprint with sizing, data flow, and fallback strategy.",
    variables: [
      {
        name: "topic",
        defaultValue: "面向桌面端与 CLI 的零后端全球静态分发市场",
        description: "系统设计主题",
        type: "text",
        required: true,
      },
      {
        name: "constraints",
        defaultValue: "日活 5 万、月运维成本 0 元、支持离线冷启动与 5 秒镜像竞速",
        description: "流量、延迟与预算约束",
        type: "textarea",
        required: true,
      },
    ],
  }),
  buildTextSeed({
    id: "data-storytelling-analyst",
    titleZh: "业务数据洞察报告",
    titleEn: "Data Storytelling Analyst",
    descriptionZh: "将原始指标表格转化为可执行的增长诊断、异常归因与 A/B 实验建议。",
    descriptionEn:
      "Transforms raw metric tables into actionable growth insights, anomaly attribution, and next A/B experiments.",
    tags: ["analytics", "product", "writing"],
    recommendedModels: ["GPT-4.1", "Gemini 2.5 Pro", "Claude Sonnet 4"],
    systemPromptZh:
      "你是资深数据分析师。严格区分相关性与因果性，禁止编造缺失数据；每个结论都绑定具体指标变化与可验证假设。",
    systemPromptEn:
      "You are a staff data analyst. Separate correlation from causation, never fabricate missing numbers, and tie every insight to a testable hypothesis.",
    userPromptZh:
      "业务目标：{{goal}}\n原始数据摘要：\n{{metrics}}\n\n请输出核心发现、可能归因与下阶段实验方案。",
    userPromptEn:
      "Business goal: {{goal}}\nRaw metrics:\n{{metrics}}\n\nSummarize key findings, plausible drivers, and recommended experiments.",
    variables: [
      {
        name: "goal",
        defaultValue: "提升 Prompt 商店从浏览到一键收藏的转化率",
        description: "业务分析目标",
        type: "text",
        required: true,
      },
      {
        name: "metrics",
        defaultValue: "列表曝光 12,400；详情点击 3,720 (30%)；Fill & Copy 试用 1,860 (50%)；收藏入库 620 (16.7%)",
        description: "指标数据",
        type: "textarea",
        required: true,
      },
    ],
  }),
  buildTextSeed({
    id: "commit-changelog-curator",
    titleZh: "发布日志与变更提炼",
    titleEn: "Release Changelog Curator",
    descriptionZh: "根据 Git Commit 列表自动按新特性、修复、破坏性变更整理用户可读的双语 Release Notes。",
    descriptionEn:
      "Converts raw Git commit logs into clean, user-facing bilingual Release Notes grouped by Features, Fixes, and Breaking Changes.",
    tags: ["release", "docs", "coding"],
    recommendedModels: ["Claude Sonnet 4", "GPT-4.1"],
    systemPromptZh:
      "你是开源项目发布维护者。将面向开发者的提交记录改写为面向最终用户的清晰更新说明，合并重复修复并高亮升级注意事项。",
    systemPromptEn:
      "You are an open-source release maintainer. Translate commit logs into user-friendly release notes highlighting upgrades and breaking changes.",
    userPromptZh:
      "版本号：{{version}}\n原始提交记录：\n{{commits}}\n\n请输出中英双语 Release Notes。",
    userPromptEn:
      "Version: {{version}}\nRaw commits:\n{{commits}}\n\nGenerate concise bilingual Release Notes.",
    variables: [
      {
        name: "version",
        defaultValue: "v0.7.0",
        description: "目标发布版本号",
        type: "text",
        required: true,
      },
      {
        name: "commits",
        defaultValue:
          "feat(market): add zero-backend market engine\nfeat(prompt-store): add 32 curated multimodal prompt seeds",
        description: "Git 提交日志",
        type: "textarea",
        required: true,
      },
    ],
  }),
];
