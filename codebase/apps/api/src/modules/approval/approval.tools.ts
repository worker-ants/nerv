// MCP — nerv_spec_approve(2026-10-11 사람 결정 · REQ-API-291) · nerv_approval_list · nerv_approval_decide
// (2026-12-24 사람 결정 · REQ-API-361 · 362). 사람이 세션에서 대답한 결정을 서버에 전한다.
//
// **결정하는 것은 사람이다**(agent-integration §2.1 원칙 3). 이 도구들이 하는 일은 "사람이 방금 이 대화에서
// 이렇게 답했다" 를 서버에 전하는 것 하나다. 셋이 함께 지킨다 —
//
//   ① **A3** — 스킬의 `allowed-tools` 에 넣지 않으므로 클라이언트가 호출마다 사람에게 묻는다.
//   ② **토큰의 옵트인 권한** `spec:approve` · `approval:decide` — 권장 묶음에 없다. 사람이 골라야 생긴다.
//   ③ **역할과 자격** — 웹의 결정과 같은 판정이고 결재 서비스 한 곳에 있다.
//
// 게이트 면제에는 도구가 없다 — 그대로 사람 전용이다(`assertHuman`).
//
// 본 지문(`seen_content_hash`)은 필수다. 초안은 가변이라 "보여 준 것" 과 "승인되는 것" 이 같아야 한다.
import { Injectable } from '@nestjs/common';
import { approvalDecision, ESCALATION_RESOLUTIONS } from '@nerv/schema';
import type { NervToolDefinition, NervToolProvider } from '../../mcp/tool-registry.js';
import { wrapText } from '../../mcp/untrusted.js';
import { requireSession } from '../session/session.tools.js';
import { ApprovalService } from './approval.service.js';

@Injectable()
export class ApprovalTools implements NervToolProvider {
  constructor(private readonly approvals: ApprovalService) {}

  readonly tools: readonly NervToolDefinition[] = [
    {
      name: 'nerv_spec_approve',
      tier: 'A3',
      phase: 'P1',
      summaryKey: 'mcp.tool.approve_on_reply',
      scope: 'spec:approve',
      inputSchema: {
        type: 'object',
        properties: {
          spec_version_id: { type: 'string', description: 'mcp.arg.approve_version' },
          seen_content_hash: { type: 'string', description: 'mcp.arg.seen_content_hash' },
          session_id: { type: 'string', description: 'mcp.arg.session_id' },
          idempotency_key: { type: 'string' },
        },
        required: ['spec_version_id', 'seen_content_hash'],
      },
      handler: async (input, ctx) =>
        this.approvals.approveDirect({
          actor: { userId: ctx.principal.userId, isAgent: ctx.principal.isAgent },
          surface: 'mcp',
          projectId: ctx.projectId,
          specVersionId: String(input['spec_version_id'] ?? ''),
          userId: ctx.principal.userId,
          seenContentHash: String(input['seen_content_hash'] ?? ''),
          // **어느 세션에서 사람이 대답했나**가 감사의 축이다 — 세션 없이는 받지 않는다
          sessionId: requireSession(ctx),
        }),
    },
    {
      name: 'nerv_approval_list',
      tier: 'A1',
      phase: 'P2',
      summaryKey: 'mcp.tool.approval_list',
      scope: 'approval:decide',
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', description: 'mcp.arg.approval_kind' },
          limit: { type: 'integer' },
          cursor: { type: 'string', description: 'mcp.arg.approval_cursor' },
          session_id: { type: 'string', description: 'mcp.arg.session_id' },
        },
      },
      handler: async (input, ctx) => {
        const page = await this.approvals.approvalsForSession({
          actor: { userId: ctx.principal.userId, isAgent: ctx.principal.isAgent },
          projectId: ctx.projectId,
          userId: ctx.principal.userId,
          sessionId: requireSession(ctx),
          kind: text(input['kind']),
          cursor: text(input['cursor']),
          limit: typeof input['limit'] === 'number' ? input['limit'] : null,
        });
        return { ...page, items: page.items.map(wrapCard) };
      },
    },
    {
      name: 'nerv_approval_decide',
      tier: 'A3',
      phase: 'P2',
      summaryKey: 'mcp.tool.approval_decide',
      scope: 'approval:decide',
      inputSchema: {
        type: 'object',
        properties: {
          approval_id: { type: 'string', description: 'mcp.arg.approval_id' },
          decision: {
            type: 'string',
            enum: [...approvalDecision.enumValues],
            description: 'mcp.arg.approval_decision',
          },
          resolution: {
            type: 'string',
            enum: [...ESCALATION_RESOLUTIONS],
            description: 'mcp.arg.approval_resolution',
          },
          comment: { type: 'string', description: 'mcp.arg.approval_comment' },
          seen_content_hash: { type: 'string', description: 'mcp.arg.approval_seen_hash' },
          session_id: { type: 'string', description: 'mcp.arg.session_id' },
          idempotency_key: { type: 'string' },
        },
        required: ['approval_id'],
      },
      handler: async (input, ctx) =>
        this.approvals.decideForSession({
          projectId: ctx.projectId,
          approvalId: String(input['approval_id'] ?? ''),
          userId: ctx.principal.userId,
          sessionId: requireSession(ctx),
          decision: text(input['decision']),
          resolution: text(input['resolution']),
          comment: text(input['comment']),
          seenContentHash: text(input['seen_content_hash']),
        }),
    },
  ];
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** 카드에서 사람이나 에이전트가 쓴 본문 — 비신뢰 경계로 감싼다(REQ-API-153) */
const CARD_TEXT_FIELDS = [
  'change_summary_md',
  'escalation_rationale',
  'finding_detail_md',
  'finding_suggestion_md',
] as const;

function wrapCard(card: Record<string, unknown>): Record<string, unknown> {
  const out = { ...card };
  for (const field of CARD_TEXT_FIELDS) {
    const value = out[field];
    if (typeof value === 'string' && value !== '') {
      out[field] = wrapText(field, value, { approval_id: String(card['id']) });
    }
  }
  return out;
}
