// MCP — nerv_question_create · cancel · list · answer. 답하는 것은 사람이다 — `nerv_question_answer` 는 사람이 세션에서
// 고른 답을 전하는 A3 도구다(2026-12-24 사람 결정 · REQ-API-363).
import { Injectable } from '@nestjs/common';
import type { NervToolDefinition, NervToolProvider } from '../../mcp/tool-registry.js';
import { wrapText } from '../../mcp/untrusted.js';
import { requireSession } from '../session/session.tools.js';
import { ApprovalService } from './approval.service.js';
import { QuestionService } from './question.service.js';
import type { QuestionResult } from './question.service.js';

/**
 * `blocking` 과 `urgency` 는 **같은 축이다**(data-model §2.7 — 질문의 열은 `urgency` 하나다).
 * 스킬과 spec-workflow §4.7 의 예시가 `blocking: true` 로 부르므로 둘 다 받되, 명시된
 * `urgency` 가 이긴다 — 더 구체적인 말이 이기는 것이 덜 놀랍다.
 *
 * 기본은 `blocking` 이다: 사람을 부르고도 그냥 진행하는 것은 에스컬레이션이 아니다.
 */
function urgencyOf(input: Record<string, unknown>): 'blocking' | 'normal' {
  if (input['urgency'] === 'normal') return 'normal';
  if (input['urgency'] === 'blocking') return 'blocking';
  return input['blocking'] === false ? 'normal' : 'blocking';
}

@Injectable()
export class QuestionTools implements NervToolProvider {
  constructor(
    private readonly questions: QuestionService,
    private readonly approvals: ApprovalService,
  ) {}

  readonly tools: readonly NervToolDefinition[] = [
    {
      name: 'nerv_question_create',
      tier: 'A2',
      // 같은 키의 재호출이 **폴링**이다(§5.3) — 공용 멱등 저장소가 최초 응답을 재생하면
      // 그 폴링은 답이 달린 뒤에도 영원히 `open` 을 받는다.
      selfIdempotent: true,
      phase: 'P1',
      summaryKey: 'mcp.tool.escalate',
      scope: 'task:update',
      inputSchema: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          options: { type: 'array', items: { type: 'string' } },
          // **출처를 단다** — 사람은 에이전트의 요약이 아니라 원문을 보고 판단한다
          context: {
            type: 'object',
            description: 'mcp.arg.question_context',
            properties: {
              spec_id: { type: 'string', description: 'spec key (e.g. SUD-DSN-UI) or UUID' },
              task_id: { type: 'string', description: 'task key (CLV-T-…) or UUID' },
              finding_id: { type: 'string', description: 'finding UUID' },
            },
          },
          escalate: {
            type: 'string',
            description: 'mcp.arg.escalate',
            enum: ['spec', 'user-decision', 'infra', 'e2e-fail-3x', 'sensitive-fix'],
          },
          urgency: { type: 'string', enum: ['blocking', 'normal'] },
          blocking: { type: 'boolean', description: 'mcp.arg.blocking' },
          wait_seconds: { type: 'integer', description: 'mcp.arg.wait_seconds' },
          session_id: { type: 'string', description: 'mcp.arg.session_id' },
          idempotency_key: { type: 'string' },
        },
        required: ['question'],
      },
      handler: async (input, ctx) => {
        const context = (input['context'] ?? {}) as {
          spec_id?: string;
          task_id?: string;
          finding_id?: string;
        };
        const result = await this.questions.create({
          projectId: ctx.projectId,
          sessionId: requireSession(ctx),
          title: String(input['question'] ?? ''),
          options: Array.isArray(input['options']) ? (input['options'] as string[]) : [],
          urgency: urgencyOf(input),
          taskId: context.task_id ?? null,
          specId: context.spec_id ?? null,
          findingId: context.finding_id ?? null,
          escalate: typeof input['escalate'] === 'string' ? input['escalate'] : null,
          ...(typeof input['wait_seconds'] === 'number'
            ? { waitSeconds: input['wait_seconds'] }
            : {}),
          idempotencyKey: ctx.idempotencyKey,
        });
        // **답변도 사람이 쓴 텍스트다**(REQ-API-153). 이 도구는 long-poll 이라 답이 여기로
        // 돌아온다 — 하트비트 역채널만 감싸면 반대 경로가 그대로 구멍이다.
        return wrapAnswer(result);
      },
    },
    {
      /**
       * **답이 필요 없어졌으면 거둔다**(2026-09-05 · 사람 결정 · REQ-API-109).
       *
       * `cancelled` 는 열거에 있었는데 만드는 경로가 없어 아무도 쓸 수 없었다. 세션에
       * 이 길이 필요한 이유는 하나다 — **답이 필요 없어진 것을 아는 쪽은 물어본 쪽뿐**
       * 이다. 막으면 그 질문이 사람의 수신함에 남고, 사람은 맥락 없이 그것을 처리한다.
       *
       * 남의 질문은 못 거둔다. 그 판정은 도메인 서비스에 있다(D-05).
       */
      name: 'nerv_question_cancel',
      tier: 'A2',
      phase: 'P1',
      summaryKey: 'mcp.tool.escalate',
      scope: 'task:update',
      inputSchema: {
        type: 'object',
        properties: {
          question_id: { type: 'string' },
          idempotency_key: { type: 'string' },
        },
        required: ['question_id'],
      },
      handler: async (input, ctx) =>
        this.questions.cancel({
          projectId: ctx.projectId,
          questionId: String(input['question_id'] ?? ''),
          userId: ctx.principal.userId,
          sessionId: requireSession(ctx),
          isAgent: true,
        }),
    },
    {
      // REST 의 목록(EP-QST-01)과 같은 권한이다 — 읽기는 처음부터 토큰에 열려 있었다
      name: 'nerv_question_list',
      tier: 'A1',
      phase: 'P2',
      summaryKey: 'mcp.tool.question_list',
      scope: 'spec:read',
      inputSchema: { type: 'object', properties: {} },
      handler: async (_input, ctx) => {
        const rows = await this.approvals.questions({ projectId: ctx.projectId, status: 'open' });
        return {
          items: rows.map((row) => ({
            ...row,
            question_id: row['id'],
            own: ctx.sessionId !== null && row['session_id'] === ctx.sessionId,
            ...(typeof row['body_md'] === 'string'
              ? {
                  body_md: wrapText('question', row['body_md'], { question_id: String(row['id']) }),
                }
              : {}),
          })),
          total: rows.length,
        };
      },
    },
    {
      name: 'nerv_question_answer',
      tier: 'A3',
      phase: 'P2',
      summaryKey: 'mcp.tool.question_answer',
      scope: 'question:answer',
      inputSchema: {
        type: 'object',
        properties: {
          question_id: { type: 'string' },
          answer_key: { type: 'string', description: 'mcp.arg.answer_key' },
          answer_md: { type: 'string', description: 'mcp.arg.answer_md' },
          session_id: { type: 'string', description: 'mcp.arg.session_id' },
          idempotency_key: { type: 'string' },
        },
        required: ['question_id'],
      },
      handler: async (input, ctx) => {
        const { session_id: askedBy, status } = await this.questions.answer({
          projectId: ctx.projectId,
          questionId: String(input['question_id'] ?? ''),
          userId: ctx.principal.userId,
          actor: { userId: ctx.principal.userId, isAgent: ctx.principal.isAgent },
          answerKey: typeof input['answer_key'] === 'string' ? input['answer_key'] : null,
          answerMd: typeof input['answer_md'] === 'string' ? input['answer_md'] : null,
          viaSessionId: requireSession(ctx),
        });
        return { status, asked_by_session_id: askedBy };
      },
    },
  ];
}

/**
 * 질문 응답의 `answer_md` 를 비신뢰 경계로 감싼다(REQ-API-153).
 *
 * `answer_key`(고른 선택지)는 감싸지 않는다 — 그것은 우리가 준 목록에서 고른 값이지 사람이
 * 쓴 글이 아니다. 답변자·시각도 서버가 적은 사실이다.
 */
function wrapAnswer(result: QuestionResult): QuestionResult {
  return result.answer_md === null
    ? result
    : {
        ...result,
        answer_md: wrapText('answer', result.answer_md, { question_id: result.question_id }),
      };
}
