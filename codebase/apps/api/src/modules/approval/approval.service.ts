// 받은 요청 — 결정 · 지시자≠승인자 · stale 승인 차단
// 정본: docs/03-proposal/spec-workflow.md §2.5·§6.4 · docs/04-mvp/api.md §2.6
//
// **승인·질문·리뷰 요청은 알림이 아니라 작업 항목이다**(§6.4). 흩어진 핑 대신 미결 액션을
// 한 곳에서 추적하는 것이 받은 요청의 존재 이유이고, Phase 1 종료 게이트가 그것을 수치로 잰다 —
// 파일럿 2주간 **플랫폼 밖에서 처리된 승인 0건**.
//
// 카드는 세 유형이다: 승인 · 질문 · 통지. 그리고 **에이전트의 요약문이 아니라 실제 diff·대상
// 리소스를 먼저 보여준다** — 매끄러운 설명으로 사람을 속여 유해한 승인을 받아내는 것이
// OWASP ASI09 가 명명한 공격 표면이고, 원문 우선 표시가 그에 대한 구조적 방어다.

import { Injectable, Logger } from '@nestjs/common';
import {
  APPROVAL_ESCALATION_SECONDS,
  APPROVAL_EXPIRY_SECONDS,
  APPROVAL_INBOX_STATES,
  APPROVAL_REMINDER_STEPS,
  APPROVAL_REMINDER_WINDOW_SECONDS,
  approvalDecision,
  bodyChange,
  canBypassUnscoped,
  canDirectApprove,
  canRevokeWaiver,
  canWaiveReviewKind,
  CODE_EVIDENCE_KINDS,
  CODE_REVIEW_KINDS,
  ESCALATION_RESOLUTIONS,
  FULL_COMMIT_SHA_PATTERN,
  INBOX_KINDS,
  msg,
  NERV_ERROR,
  NERV_EVENT,
  NERV_EVENT_PHASE2,
  newId,
  questionStatus,
  reviewKind,
  ROLE_QUEUE_REVIEW_THRESHOLD,
  ROLE_QUEUE_REVIEW_WINDOW_DAYS,
  scopesForRoles,
  SELF_APPROVAL_ROLES,
  waivableReviewKinds,
} from '@nerv/schema';
import type {
  ApprovalInboxState,
  CrActions,
  EscalationResolution,
  InboxKind,
  Message,
  NervErrorCode,
} from '@nerv/schema';
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import {
  DECIDER_ROLES,
  approvalsRequiredExpr,
  bulkBlockReasonSql,
  canApproveReasonSql,
  canBulkApproveSql,
  quorumSql,
  canApproveExpr,
  canApproveSql,
  eligibleSql,
  quorumColumnsSql,
  selfKindOf,
} from './approval-policy.js';
import { InjectDb, toDate } from '../../common/database.module.js';
import {
  cursorId,
  cursorTimestamp,
  decodeCursor,
  encodeCursor,
  pageLimit,
} from '../../common/cursor.js';
import { entityRef } from '../../common/entity-ref.js';
import { assertVocab } from '../../common/query-vocab.js';
import { sqlArray, sqlSeconds } from '../../common/sql-array.js';
import type { NervDb } from '../../common/database.module.js';
import { memberOfProjectSql, scopeFilterSql } from '../../common/member-scope.js';
import { NervError } from '../../common/nerv-exception.filter.js';
import { assertHuman } from '../../common/human-only.js';
import type { Actor } from '../../common/human-only.js';
import { EventService } from '../event/event.service.js';
import { closeRequestNotifications } from '../event/request-notifications.js';
import { SpecService } from '../spec/spec.service.js';
import {
  changeRequestImpact,
  changeRequestOutcomeOfVersion,
  defaultActions,
  planChangeRequestInTx,
} from '../spec/change-request.service.js';
import type { ChangeRequestOutcome } from '../spec/change-request.service.js';
import { AuthService } from '../auth/auth.service.js';
import { wakeWaitingSessionInTx } from './session-wake.js';
import { writeResolutionInTx } from '../review/escalation.js';

export type ApprovalDecision = 'approve' | 'reject' | 'comment';

/** 바로 승인 한 건의 결과(EP-SPEC-27 · `nerv_spec_approve` · REQ-API-287) */
export interface DirectApproveResult {
  /** `approved` 면 확정, `in_review` 면 다른 사람의 승인을 기다린다(T3) */
  status: 'approved' | 'in_review';
  spec_key: string;
  version_id: string;
  version_no: number;
  gate_tier: string | null;
  /** 등급이 사람을 요구하지 않았나(T0 · T1) — 그래도 승인자는 누른 사람이다 */
  auto_passed: boolean;
  /** 아직 기다리는 결재 — 확정됐으면 null */
  approval_id: string | null;
  quorum?: { given: number; required: number; satisfied: boolean };
  self_approved?: true;
  /** 확정이면 그 문서, 기다리면 남은 자리의 카드 */
  web_url: string;
  /**
   * 이 승인이 변경 요청을 확정했으면 그 CR 과 함께 한 일(2026-10-16 사람 결정 · REQ-API-351) — 고른 적이 없으면 기본값
   * (`actions_source: default` — 파생 · 재검증 작업을 만든다)이다. 에이전트는 `created_tasks` 를 사람에게 그대로 보고한다
   */
  change_request?: ChangeRequestOutcome;
}

/** 일괄 바로 승인의 항목별 결과 — **200 이 전부 성공을 뜻하지 않는다**(REQ-API-289) */
export interface DirectBulkResult {
  version_id: string;
  ok: boolean;
  status?: 'approved' | 'in_review';
  spec_key?: string;
  quorum?: { given: number; required: number; satisfied: boolean };
  code?: NervErrorCode;
  kind?: string | null;
  descriptor?: Message;
  /** 이 승인이 변경 요청을 확정했으면 그 CR 과 함께 한 일 — 한 건 바로 승인과 같은 모양(2026-10-17 · REQ-API-359) */
  change_request?: ChangeRequestOutcome;
}

/** 결정 한 건의 결과(EP-APR-03) */
export interface DecideResult {
  decision: ApprovalDecision;
  subject_type: string;
  subject_id: string;
  /** 에스컬레이션 카드의 처분(2026-10-16 · REQ-API-336) — 그 카드에만 온다 */
  resolution?: string;
  /** 정족수 — 스펙 승인에만 있다. `satisfied: false` 면 **아직 확정이 아니다** */
  quorum?: { given: number; required: number; satisfied: boolean };
  /** 자기 결재를 승인했는가(완화로 지났다 — 감사에 남는 사실을 응답에도 준다) */
  self_approved?: true;
  /** 이 결정이 변경 요청을 확정했으면 그 CR 과 함께 한 일(2026-10-16 사람 결정 · REQ-API-351) */
  change_request?: ChangeRequestOutcome;
}

/**
 * 일괄이 받는 결정 — 어휘에서 `comment` 만 뺀다(EP-APR-06).
 *
 * 목록을 손으로 적지 않고 enum 에서 깎아 내는 이유는 D-05 와 같다: 결정 어휘가 늘면
 * 여기도 함께 늘어야 하고, 손으로 적은 목록은 그때 조용히 옛 어휘로 남는다.
 */
const BULK_DECISIONS = approvalDecision.enumValues.filter((d) => d !== 'comment');

/** CR 카드가 그리는 델타 줄 수 — 나머지는 CR 상세에서 본다(ui-wireframes §2.7 ⑥) */
const CR_CARD_DELTA_LINES = 5;

/**
 * 대기의 첫째 키 — **누를 수 있는 것이 먼저**다(2026-09-25 · REQ-API-184 · 사람 결정 D2).
 *
 * 질문은 멤버 누구나 답하므로 늘 0 이고, 결재는 서버 판정(`can_approve`)이 거짓일 때만 1 이다.
 * 잠긴 카드는 목록에서 빠지지 않는다 — 요청자가 스스로 거둘(거절) 길이고 이유가 카드에
 * 적힌다(REQ-API-137). 다만 **뒤로 간다**: 잠긴 카드가 요청 시각 순으로 한가운데 끼면, 누를 수
 * 있는 것을 다 처리해도 첫 쪽이 누를 수 없는 것으로 차 있었다.
 */
function lockRank(row: Record<string, unknown>): 0 | 1 {
  return row['subject_type'] !== 'question' && row['can_approve'] === false ? 1 : 0;
}

/**
 * 대기 목록의 두 소스(결재 · 질문)를 **같은 키로** 세운다 — `(잠김, 시각 ASC, id ASC)`.
 *
 * `cursor_at` 은 DB 가 준 텍스트라 사전순 비교가 곧 시각순이다(같은 타임존·같은 형식).
 * 시각이 같으면 `id` 가 가른다 — uuidv7 이라 그 순서가 삽입 순서다.
 */
function compareByCursor(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const al = lockRank(a);
  const bl = lockRank(b);
  if (al !== bl) return al - bl;
  const at = String(a['cursor_at'] ?? '');
  const bt = String(b['cursor_at'] ?? '');
  if (at !== bt) return at < bt ? -1 : 1;
  return String(a['id']) < String(b['id']) ? -1 : 1;
}

/**
 * **카드의 유형**(2026-10-16 · 사람 결정 D3 · api.md EP-APR-01 `kind` · REQ-API-337) — `INBOX_KINDS` 의 값. 스펙 결재는 그 버전을
 * 변경 요청이 감싸면 `cr`, 에스컬레이션 카드는 변경 요청으로 보냈으면 `cr` 이다. 받은 요청의 조건(`inboxConditions`)이 잇는
 * `cr` · `er` 를 전제한다. 판정은 여기 한 곳이다 — 화면이 유형을 다시 짐작하면 필터의 수와 카드가 갈라진다.
 */
function approvalKindSql(): SQL {
  return sql`(CASE
    WHEN a.subject_type = 'spec_version' AND cr.id IS NOT NULL THEN 'cr'
    WHEN a.subject_type = 'spec_version' THEN 'spec'
    WHEN a.subject_type = 'escalation' AND er.change_request_id IS NOT NULL THEN 'cr'
    WHEN a.subject_type = 'escalation' THEN 'escalation'
    WHEN a.subject_type = 'change_request' THEN 'cr'
    ELSE a.subject_type::text
  END)`;
}

/**
 * **기다리는 결재 — 결재 SLA 의 대상**(2026-10-11 · REQ-API-296 · 2026-10-15 · REQ-API-304 · 305). 받은 요청의 대기 조건과
 * 같다: 보관한 프로젝트 · 거절이나 만료로 초안이 된 문서의 남은 자리 · 보관한 작업의 계획 승인은 대기가 아니다. 면제는
 * 낸 순간 결정이다. 리마인더 · 지연 · 만료 · 개요의 지연 수가 이 한 벌을 쓴다 — 손으로 네 번 적으면 한쪽만 고쳐진다.
 */
function waitingApprovalsSql(): { from: SQL; where: SQL } {
  return {
    from: sql`FROM approval a
          JOIN project p ON p.id = a.project_id
     LEFT JOIN spec_version sv ON sv.id = a.subject_id AND a.subject_type = 'spec_version'
     LEFT JOIN task plan_task ON plan_task.id = a.subject_id AND a.subject_type = 'plan'`,
    where: sql`WHERE a.decision IS NULL AND NOT a.is_bypass
           AND p.archived_at IS NULL
           AND (sv.id IS NULL OR sv.status = 'in_review')
           AND NOT (a.subject_type = 'plan' AND plan_task.archived_at IS NOT NULL)`,
  };
}

/**
 * **이 자리가 이번 라운드에 만료됐는가**(2026-10-15 · REQ-API-304). 만료는 결재 행에 결정을 쓰지 않으므로 이벤트에서
 * 파생한다 — 그 버전의 ★`approval.expired` 가 이 자리의 요청 뒤에 났으면 만료다. 다시 제출하면 남은 자리의 요청 시각이
 * 그 제출로 바뀌어 다시 대기가 된다. `approval a` 를 전제한다.
 */
function expiredInRoundSql(): SQL {
  return sql`(a.subject_type = 'spec_version' AND EXISTS (
    SELECT 1 FROM event ex
     WHERE ex.subject_type = 'spec_version' AND ex.subject_id = a.subject_id
       AND ex.type = ${NERV_EVENT.APPROVAL_EXPIRED}
       AND ex.occurred_at >= a.requested_at))`;
}

/** 그 만료의 시각 — 만료 탭의 정렬 · 커서 · 표시가 쓴다 */
function expiredAtSql(): SQL {
  return sql`(SELECT max(ex.occurred_at) FROM event ex
     WHERE ex.subject_type = 'spec_version' AND ex.subject_id = a.subject_id
       AND ex.type = ${NERV_EVENT.APPROVAL_EXPIRED}
       AND ex.occurred_at >= a.requested_at)`;
}

/** 일괄 결정의 항목별 결과 — **200 이 전부 성공을 뜻하지 않는다**(REQ-API-164) */
export interface BulkDecisionResult {
  id: string;
  ok: boolean;
  code?: NervErrorCode;
  /** `already_decided`·`stale_approval`·`bulk_quorum` 등 — 화면이 이 값으로 문장을 고른다 */
  kind?: string | null;
  /**
   * 사람에게 보일 문장의 **재료**다. 렌더는 로케일을 아는 표면이 한다 — 도메인 서비스는
   * 요청 로케일을 모르고, 알아야 한다면 판정과 표현이 한 자리에 섞인다(D-05).
   */
  descriptor?: Message;
  quorum?: { given: number; required: number; satisfied: boolean };
  /**
   * 이 결정이 변경 요청을 확정했으면 그 CR 과 함께 한 일 — 한 건 결정(EP-APR-03)과 같은 모양이다(2026-10-17 사람 결정 · REQ-API-359).
   * 화면은 이것으로 일괄 토스트에 만든 작업 수를 적는다
   */
  change_request?: ChangeRequestOutcome;
}

export interface InboxCard extends Record<string, unknown> {
  id: string;
  subject_type: string;
  subject_id: string;
  /** 카드 제목 — 대상 리소스의 표시 키 */
  subject_key: string | null;
  requested_by: string;
  requested_at: string;
  /** 요약이 아니라 **원문**이다(§6.4) */
  body_md: string | null;
  /** 지시자≠승인자 — 이 카드를 내가 승인할 수 있는가 */
  self_requested: boolean;
  /** 지시자≠승인자 규칙과 그 완화(소규모·admin)를 서버가 판정한 결과 */
  can_approve: boolean;
  /**
   * **왜 못 누르는가**(2026-09-07 · REQ-API-137). 잠긴 단추에 이유가 없으면 사람은 화면이
   * 고장 났다고 읽는다 — `author`·`session_owner`·`self_requested`·`missing_role`·
   * `not_in_role_queue`·`not_assignee`·`already_approved` 중 하나이고, 누를 수 있으면 NULL 이다.
   */
  can_approve_reason: string | null;
  /** 직군 슬롯(있으면) — 이 카드가 어느 역할 큐의 것인가 */
  assignee_role: string | null;
  /** stale 판정용 — 결정 시점에 내용이 바뀌었는지 본다 */
  content_hash: string | null;
}

/** 받은 요청 한 쪽 — §1.6 봉투(EP-APR-01) */
export interface InboxPage {
  items: Record<string, unknown>[];
  next_cursor: string | null;
  /** 같은 조건의 **전체 수**(REQ-API-166) — 잠긴 카드까지 */
  total: number;
  /**
   * 그중 **내가 누를 수 있는 것**(질문 + `can_approve` 가 참인 결재 · REQ-API-184). 대기 목록에만
   * 온다 — 처리됨에는 누를 것이 없다(없는 값은 없는 것으로 온다 · `can_approve` 와 같은 규율).
   */
  actionable_total?: number;
  /**
   * **유형마다 대기 수**(2026-10-16 · REQ-API-337) — 대기 목록에만 온다. 유형 필터를 빼고 같은 조건으로 센다(리뷰 센터의 facet 과
   * 같은 뜻 — 그 유형을 고르면 몇 건이 보이는가)
   */
  kind_counts?: Record<InboxKind, number>;
}

@Injectable()
export class ApprovalService {
  private readonly logger = new Logger(ApprovalService.name);

  constructor(
    private readonly events: EventService,
    private readonly specs: SpecService,
    private readonly auth: AuthService,
    @InjectDb() private readonly db: NervDb,
  ) {}

  /**
   * 지정 승인자가 있으면 그 사람(또는 admin), 없으면 **역할 큐**다.
   *
   * 역할 큐는 `approval:decide` 를 가진 역할이고(정본: `ROLE_SCOPES`), 그 목록을 여기서
   * 다시 적지 않는다 — 역할이 늘거나 권한이 바뀌면 두 벌 중 하나만 고쳐지기 때문이다.
   */
  private async assertMayDecide(
    projectId: string,
    userId: string,
    assigneeUserId: string | null,
    assigneeRole: string | null,
    subjectType?: string,
  ): Promise<void> {
    const roles = await this.auth.assertMembership(userId, projectId);
    // **에스컬레이션 카드의 담당자 칸은 기본 큐에 더하는 사람이다**(2026-10-16 · 사람 결정 D3 · `escalationQueueSql`) — 목록 ·
    // 알림과 같은 규칙이다
    if (
      subjectType === 'escalation' &&
      assigneeRole === null &&
      scopesForRoles(roles).has('approval:decide')
    ) {
      return;
    }
    if (assigneeUserId !== null) {
      if (assigneeUserId === userId || roles.includes('admin')) return;
      throw new NervError(NERV_ERROR.FORBIDDEN, msg('error.approval.not_assignee'), {
        kind: 'not_assignee',
        roles,
      });
    }
    // **직군 슬롯**(2026-09-07 · REQ-API-138). 매트릭스의 ○ 는 "지정 시" 라는 뜻이고, 그 지정이
    // 이 열이다 — 슬롯에 역할이 적혀 있으면 그 역할(또는 admin)만 내린다. planner 라고 해서
    // designer 자리의 결재를 대신 내리면 직군 교차라는 게이트의 뜻이 사라진다.
    if (assigneeRole !== null) {
      if ((roles as readonly string[]).includes(assigneeRole) || roles.includes('admin')) return;
      throw new NervError(
        NERV_ERROR.FORBIDDEN,
        msg('error.approval.not_in_role_queue', { role: assigneeRole }),
        { kind: 'not_in_role_queue', role: assigneeRole, roles },
      );
    }
    if (scopesForRoles(roles).has('approval:decide')) return;
    throw new NervError(
      NERV_ERROR.FORBIDDEN,
      msg('error.auth.scope_missing', { scope: 'approval:decide' }),
      {
        kind: 'missing_scope',
        required: ['approval:decide'],
        roles,
      },
    );
  }

  /**
   * **기다리던 세션을 깨운다** — 다른 대기 사유가 없을 때만(2026-09-07 · REQ-API-134). 결정(`decideInTx`)과 만료
   * (`expireOne` · 2026-10-15 · REQ-API-304)가 같은 규칙을 쓰고, 에스컬레이션 카드가 다른 길로 닫힐 때(2026-10-16 · REQ-API-335)도
   * 같은 함수다 — 규칙은 `session-wake.ts` 한 곳이다.
   */
  private async wakeWaitingSession(
    tx: Parameters<Parameters<NervDb['transaction']>[0]>[0],
    sessionId: string,
    /** 지금 닫히는 결재 — 남은 대기로 세지 않는다 */
    closedApprovalIds: readonly string[],
  ): Promise<void> {
    await wakeWaitingSessionInTx(tx, sessionId, closedApprovalIds);
  }

  /**
   * 결정을 **대상에 적용한다** — 결재 행을 고치는 것만으로는 아무 일도 일어나지 않는다.
   *
   * 지금 아는 대상은 `spec_version` 하나다. `question` 은 전용 경로(`questions.answer`)가
   * 이미 상태를 옮기고, `plan`·`gate_bypass` 는 결재 자체가 사실이라 옮길 상태가 없다.
   * **모르는 대상은 조용히 넘어간다** — 여기서 던지면 결정 자체가 롤백되고, 그건 "결재는
   * 됐는데 문서가 안 움직였다" 보다 더 나쁜 자리다.
   */
  private async applyToSubject(
    tx: Parameters<Parameters<NervDb['transaction']>[0]>[0],
    emit: Parameters<Parameters<EventService['transact']>[0]>[1],
    input: {
      projectId: string;
      userId: string;
      decision: ApprovalDecision;
      comment?: string;
      viaSessionId?: string | null;
    },
    approval: { subject_type: string; subject_id: string; submitted_at?: string | null },
  ): Promise<{ given: number; required: number; satisfied: boolean } | null> {
    if (approval.subject_type !== 'spec_version') return null;
    if (input.decision === 'approve') {
      // **정족수 집계는 직렬화한다**(2026-09-07 · REQ-API-140). 두 승인이 동시에 들어오면
      // 각자 "나까지 1건" 을 세고 **아무도 전이하지 않는** 경합이 생긴다 — 대상 행을 먼저
      // 잠가 한 줄로 세운다. 잠그는 것이 결재 행이 아니라 문서인 이유는, 세는 대상이
      // 그 문서의 슬롯 전부이기 때문이다.
      await tx.execute(
        sql`SELECT id FROM spec_version WHERE id = ${approval.subject_id} FOR UPDATE`,
      );
      const { rows: counted } = await tx.execute<{ required: number; given: number }>(
        quorumSql(approval.subject_id, approval.submitted_at ?? null),
      );
      const required = counted[0]?.required ?? 1;
      const given = counted[0]?.given ?? 0;
      if (given < required) {
        // **아직 확정이 아니다.** 이 자리가 없던 동안 첫 승인이 문서를 approved 로 옮겼고,
        // T3 의 "서로 다른 2인" 은 문서에만 적혀 있는 약속이었다(실측 3건 모두 1인 승인).
        return { given, required, satisfied: false };
      }
      await this.specs.approveInTxForApproval(tx, emit, {
        projectId: input.projectId,
        specVersionId: approval.subject_id,
        approverUserId: input.userId,
        viaSessionId: input.viaSessionId ?? null,
      });
      return { given, required, satisfied: true };
    }
    // **`comment` 도 문서를 움직인다** — 되돌려 놓는다(2026-09-02).
    //
    // 예전에는 "말만 남기는 결정" 이라 대상을 건드리지 않았다. 그런데 결정이 적히는
    // 순간 카드는 받은 요청에서 사라지고(`decision IS NULL` 만 보인다) 재결정은
    // `already_decided` 로 막힌다. 문서는 `in_review` 에 남는데 그 상태는 편집 불가이고
    // (D-02: 가변 구간은 draft 하나뿐) 제출도 draft 만 받으므로, **고칠 수도 다시 낼 수도
    // 없는 문서**가 된다 — 검토자가 "한 가지만 확인해 주세요" 를 누른 대가치고는 무겁다.
    //
    // 3.5 §2.5 는 이 결정을 "comment + 승인자가 직접 draft 편집 → 재제출" 로 그린다.
    // 그러려면 편집 가능한 상태여야 한다. 거절과 다른 것은 **뜻**이지 상태가 아니다 —
    // 이벤트는 `spec.rejected` 가 아니라 코멘트로 남는다.
    if (input.decision === 'reject' || input.decision === 'comment') {
      await this.specs.rejectInTxForApproval(tx, emit, {
        projectId: input.projectId,
        specVersionId: approval.subject_id,
        reviewerUserId: input.userId,
        comment: input.comment ?? '',
        ...(input.decision === 'comment' ? { asComment: true } : {}),
      });
    }
    return null;
  }

  /**
   * EP-APR-05 프로젝트 소속 받은 요청 — **전역과 같은 목록을 프로젝트로 좁힌 것**이다.
   *
   * 예전에는 자기 질의를 따로 들고 있었고, 그래서 **같은 질문에 다른 답**을 냈다
   * (실측 2026-09-24 · 결재 3 + 질문 2 를 심고 나란히 부른 결과):
   *
   *   ① **질문을 싣지 않았다** — 전표는 "그 프로젝트의 받은 요청(**결재 + 질문**)" 이라
   *      적는데 결재만 왔다. S7 이 프로젝트 안에서 읽는 곳이라면서 전역과 다른 목록을
   *      보여 주고 있었다.
   *   ② **보관한 프로젝트의 결재를 계속 내보냈다.** 2026-08-27 에 전역 쪽에서 고친 그
   *      결함이(치운 프로젝트를 사람이 계속 결재하도록 두면 받은 요청을 못 믿게 된다)
   *      이 표면에는 오지 않았다 — 보관 뒤 전역 0건 · 여기 3건.
   *   ③ **열이 달라 카드를 그릴 수 없었다.** `waiting_seconds`(카드의 필수 표기 —
   *      얼마나 기다렸나)·`project_slug`(링크)·`spec_key`·`spec_title` 이 없고 제목은
   *      `subject_key` 라는 다른 이름으로 왔다.
   *
   * 판정이 두 벌이면 언젠가 한쪽만 고쳐진다(D-05) — 실제로 셋 다 그렇게 벌어졌다.
   * 그래서 질의를 없애고 **전역 표면을 프로젝트로 좁혀 부른다.** 이 표면이 따로 있는
   * 이유는 주소뿐이다(프로젝트 안에서 읽는 곳).
   */
  async inbox(input: {
    projectId: string;
    userId: string;
    /** 사람 전용 게이트의 축 — 전역 경로(EP-APR-01)와 같은 규칙이다(D-05 · REQ-API-123) */
    actor: Actor;
    state?: string | null;
    cursor?: string | null;
    limit?: string | number | null;
    /** 유형(2026-10-16 · REQ-API-337) — EP-APR-01 과 같다 */
    kind?: string | null;
  }): Promise<InboxPage> {
    return this.inboxGlobal({
      actor: input.actor,
      userId: input.userId,
      state: input.state ?? null,
      projectId: input.projectId,
      cursor: input.cursor ?? null,
      limit: input.limit ?? null,
      kind: input.kind ?? null,
    });
  }

  /**
   * EP-APR-01 전역 받은 요청 — **내 결정을 기다리는 것만** 센다(spec-workflow §6.6 원칙 3).
   *
   * 프로젝트를 가로지르는 이유는 사람의 하루가 프로젝트로 나뉘어 있지 않기 때문이다.
   * 승인 3유형(스펙 승인·플랜·질문)이 한 줄에 섞여 나오고, 각 카드는 **얼마나 기다렸는지**를
   * 들고 온다 — 대기 시간이 보이지 않으면 승인은 조용히 늦어진다(P4).
   */
  /**
   * EP-APR-07 — **범위별 결정 수**(2026-09-27 · 사람 결정 N1 · N2 · REQ-API-218).
   *
   * 받은 요청의 조직 · 프로젝트 칸과 사이드바의 프로젝트 줄이 이 수를 쓴다. 예전에는 홈과 개요가
   * 프로젝트마다 EP-APR-05 를 한 번씩 불러 `actionable_total` 을 읽었다. 대기 목록과 **같은 조건**
   * (`inboxConditions`)을 프로젝트로 묶어 센다 — 합계가 EP-APR-01 의 `total` · `actionable_total` 과 같다.
   * 결정할 것이 없는 프로젝트도 0 으로 준다.
   */
  async inboxScopes(input: { actor: Actor; userId: string }): Promise<{
    items: Record<string, unknown>[];
    total: { pending: number; actionable: number };
  }> {
    assertHuman(input.actor, 'inbox', '/inbox');
    const { approvalFrom, approvalWhere, questionFrom, questionWhere } = this.inboxConditions(
      input.userId,
      'pending',
      sql``,
    );
    const { rows } = await this.db.execute<{
      org_slug: string;
      org_name: string;
      project_id: string;
      project_slug: string;
      project_name: string;
      pending: number;
      actionable: number;
    }>(sql`
      WITH ap AS (
             SELECT p.id AS project_id, count(*)::int AS pending,
                    count(*) FILTER (WHERE ${canApproveExpr(input.userId)})::int AS actionable
               ${approvalFrom} ${approvalWhere}
              GROUP BY p.id),
           qs AS (
             SELECT p.id AS project_id, count(*)::int AS pending
               ${questionFrom} ${questionWhere}
              GROUP BY p.id)
      SELECT o.slug AS org_slug, o.name AS org_name,
             p.id AS project_id, p.slug AS project_slug, p.name AS project_name,
             (coalesce(ap.pending, 0) + coalesce(qs.pending, 0))::int AS pending,
             -- 질문은 늘 누를 수 있다 — 총계의 actionable_total 과 같은 셈이다
             (coalesce(ap.actionable, 0) + coalesce(qs.pending, 0))::int AS actionable
        FROM project p
        JOIN organization o ON o.id = p.org_id
   LEFT JOIN ap ON ap.project_id = p.id
   LEFT JOIN qs ON qs.project_id = p.id
       WHERE p.archived_at IS NULL
         AND ${memberOfProjectSql(input.userId)}
       ORDER BY o.slug, p.name, p.slug
    `);
    return {
      items: rows,
      total: {
        pending: rows.reduce((sum, r) => sum + r.pending, 0),
        actionable: rows.reduce((sum, r) => sum + r.actionable, 0),
      },
    };
  }

  /**
   * **받은 요청의 조건 한 벌**(2026-09-27 · REQ-API-217). 목록 · 총계 · 범위별 수(EP-APR-07)가 같은
   * 식을 봐야 칸의 수와 목록이 어긋나지 않는다 — 손으로 두 번 적으면 언젠가 한쪽만 고쳐진다.
   */
  private inboxConditions(
    userId: string,
    state: ApprovalInboxState,
    projectFilter: SQL,
    /** 유형 필터(2026-10-16 · REQ-API-337) — 비었으면 거르지 않는다 */
    kinds: readonly InboxKind[] = [],
    /** 질문을 뺀다(REQ-API-361) — `escalation` 필터가 질문도 포함하므로 유형 필터로는 뺄 수 없다 */
    withoutQuestions = false,
  ): { approvalFrom: SQL; approvalWhere: SQL; questionFrom: SQL; questionWhere: SQL } {
    // **만료는 결정이 아니다**(2026-10-15 · REQ-API-304) — 결재 행에는 결정이 없고, 그 라운드의 만료 이벤트가 사실이다
    const stateFilter =
      state === 'decided'
        ? sql`a.decision IS NOT NULL`
        : state === 'expired'
          ? sql`a.decision IS NULL AND ${expiredInRoundSql()}`
          : sql`a.decision IS NULL`;
    /**
     * **두 탭은 다른 질문에 답한다**(2026-09-24 · 사람 결정 · REQ-API-165).
     *
     * 한 `WHERE` 절이 둘을 겸하는 동안 처리됨 탭은 **결정이 문서를 움직인 순간 그 기록을
     * 잃었다**: 승인하면 `approved`, 거절하면 `draft` 라 `sv.status = 'in_review'` 에서
     * 함께 탈락했다. 살아남는 것은 문서를 안 움직인 것(T3 첫 승인)과 스펙이 아닌 것뿐이고,
     * 그 줄은 **대기 탭을 위해 쓴 것**이다(거절로 draft 가 된 문서의 남은 슬롯은 대기가
     * 아니다). 실측 2026-09-24: 넷을 결정하니 둘이 사라졌다.
     *
     * `eligibleSql` 도 같다 — 그것은 "이 카드가 **내 큐인가**" 를 묻는 식이라 결정된 카드에
     * 물으면 엉뚱한 답이 나온다. 남이 낸 면제가 내 처리됨에 뜨고 내가 끝낸 것은 빠졌다.
     * 처리됨이 답해야 하는 질문은 하나다 — **내가 결정한 것**(빈 상태 문구가 그렇게 적고,
     * 매뉴얼도 "지워지지 않으므로 나중에도 읽을 수 있습니다" 라고 약속한다).
     */
    const scopeFilter =
      state === 'decided'
        ? sql`a.decided_by_user_id = ${userId}`
        : state === 'expired'
          ? // 만료 탭은 **내 큐였던 것**이다 — 결정을 기다리던 카드가 결정 없이 끝났다(문서는 이미 초안이다)
            eligibleSql(userId)
          : sql`${eligibleSql(userId)}
         -- **거절로 draft 가 된 문서의 남은 슬롯은 대기가 아니다**(2026-09-07). 슬롯이
         -- 여럿인 결재에서 하나가 reject 되면 문서는 draft 로 돌아가는데, 결정되지 않은
         -- 나머지 슬롯은 그대로 남아 있다 — 그것을 대기 목록에 두면 이미 끝난 라운드를
         -- 사람이 계속 결재하게 된다. 만료로 초안이 된 문서도 같다(2026-10-15).
         AND (sv.id IS NULL OR sv.status = 'in_review')
         -- **변경 요청이 검토 중이면 그 CR 의 planner 카드는 쉰다**(2026-10-16 · REQ-API-334). 그동안은 스펙 결재 카드가 같은
         -- CR 카드로 보인다 — 같은 일을 두 장으로 보이지 않는다. 결재가 초안을 돌려보내면 다시 보인다
         AND NOT (a.subject_type = 'escalation' AND coalesce(ecr.status::text, '') = 'in_review')`;
    /**
     * FROM 과 WHERE 를 조각으로 뽑는다 — 목록과 **총계가 같은 조건을 봐야** 하기 때문이다.
     *
     * 배지와 목록이 어긋나면 지울 수 없는 숫자가 남는다(알림 배지에서 이미 겪은 자리 ·
     * REQ-WEB-035). 손으로 두 번 적으면 언젠가 한쪽만 고쳐진다.
     */
    const approvalFrom = sql`FROM approval a
        JOIN project p ON p.id = a.project_id
   LEFT JOIN spec_version sv ON sv.id = a.subject_id AND a.subject_type = 'spec_version'
   LEFT JOIN agent_session owner ON owner.id = sv.author_session_id
   LEFT JOIN task plan_task ON plan_task.id = a.subject_id AND a.subject_type = 'plan'
   -- 카드의 유형을 정하는 둘(2026-10-16 · REQ-API-337) — 스펙 결재를 감싼 변경 요청 · 에스컬레이션 카드가 넘긴 처분과 그 CR
   LEFT JOIN change_request cr ON a.subject_type = 'spec_version' AND cr.proposed_version_id = a.subject_id
   LEFT JOIN resolution er ON er.id = a.subject_id AND a.subject_type = 'escalation'
   LEFT JOIN change_request ecr ON ecr.id = er.change_request_id`;
    const memberOfProject = memberOfProjectSql(userId);
    // **유형 필터**(2026-10-16 · 사람 결정 D3 · REQ-API-337) — 목록 · 총계가 같은 식을 본다. 질문은 `question` 이면 모두,
    // `escalation` 이면 사유가 있는 것만이다(카드 모양은 질문 그대로다)
    const approvalKindFilter =
      kinds.length === 0 ? sql`` : sql` AND ${approvalKindSql()} = ANY(${sqlArray(kinds, 'text')})`;
    const questionKindFilter = withoutQuestions
      ? sql` AND false`
      : kinds.length === 0 || kinds.includes('question')
        ? sql``
        : kinds.includes('escalation')
          ? sql` AND q.escalate IS NOT NULL AND q.escalate <> 'no'`
          : sql` AND false`;
    const approvalWhere = sql`WHERE ${stateFilter}${projectFilter}${approvalKindFilter}
         -- **보관한 프로젝트의 결재는 여기 오지 않는다**(2026-08-27 · 사람 보고).
         -- 목록에는 보이는데 누르면 아무 일도 일어나지 않았다 — 치운 프로젝트를
         -- 사람이 계속 결재하도록 두는 것은 받은 요청을 못 믿게 만드는 가장 빠른 길이다.
         AND p.archived_at IS NULL
         -- **보관한 작업의 계획 승인은 기다리지 않는다**(2026-10-10 · REQ-API-286) — 잡을 수 없는 작업의 결재다.
         -- 닫지 않고 거른다: 결정 어휘에 "거둠" 이 없고, 사람이 복원하면 그 카드가 다시 산다
         AND NOT (a.subject_type = 'plan' AND a.decision IS NULL AND plan_task.archived_at IS NOT NULL)
         -- 대기는 **내 큐**(지정·역할 슬롯·기본 큐 · REQ-API-137) · 처리됨은 **내가 결정한 것**
         AND ${scopeFilter}
         AND ${memberOfProject}`;
    const questionFrom = sql`FROM question q
        JOIN project p ON p.id = q.project_id`;
    const questionWhere = sql`WHERE q.status = 'open'${projectFilter}${questionKindFilter}
         -- 승인 카드와 **같은 조건**이다. 한쪽만 걸렀더니 보관한 프로젝트의 질문
         -- 카드가 받은 요청에 그대로 남았다(실측 2026-08-27) — 받은 요청은 한 목록이므로
         -- 두 갈래가 같은 규칙을 써야 그 목록이 한 가지 뜻을 갖는다.
         AND p.archived_at IS NULL
         AND ${memberOfProject}`;

    return { approvalFrom, approvalWhere, questionFrom, questionWhere };
  }

  /**
   * EP-SPEC-26 — **이 프로젝트에서 내가 결정할 수 있는 스펙 결재**(2026-10-04 · 사람 결정 A1 · A2 · REQ-API-267).
   *
   * 스펙 목록의 "결재 대기" 칩이 이것으로 트리를 거르고, 거기서 고른 문서를 받은 요청과 같은 일괄 결정
   * (EP-APR-06)으로 보낸다. **판정은 받은 요청과 한 벌이다** — 같은 큐 조건(`inboxConditions`)과 같은 판정 식
   * (`can_approve` · `can_bulk_approve` · 사유 · 정족수)을 쓴다. 트리 노드에 사람마다 다른 결재 필드를 얹지 않는
   * 이유는 트리 응답이 사람마다 달라지고 모든 트리 요청이 무거워지기 때문이다(A2).
   *
   * 문서마다 **한 줄**이다 — T3 는 결재 칸이 둘이라 같은 사람에게 둘이 보일 수 있는데, 화면은 문서를 고르므로
   * 내가 누를 수 있는 칸을 앞세워 하나만 준다. 보관한 문서는 목록에 없으므로 빠진다.
   */
  async pendingSpecApprovals(input: {
    actor: Actor;
    userId: string;
    projectId: string;
  }): Promise<{ items: Record<string, unknown>[] }> {
    assertHuman(input.actor, 'inbox', '/inbox');
    const { approvalFrom, approvalWhere } = this.inboxConditions(
      input.userId,
      'pending',
      sql` AND p.id = ${input.projectId}`,
    );
    const { rows } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT DISTINCT ON (x.spec_key) x.* FROM (
        SELECT a.id, a.id AS approval_id, sv.id AS version_id, sv.version_no,
               s.key AS spec_key, s.title AS spec_title, a.assignee_role::text AS assignee_role,
               a.requested_at, (a.requested_by_user_id = ${input.userId}) AS self_requested,
               ${canApproveSql(input.userId)},
               ${canApproveReasonSql(input.userId)},
               ${canBulkApproveSql(input.userId)},
               ${bulkBlockReasonSql(input.userId)},
               encode(sv.content_hash, 'hex') AS content_hash,
               ${quorumColumnsSql()},
               gate.payload->>'gate_tier' AS gate_tier,
               -- 직전 버전과 견준 크기(REQ-API-271) — 일괄 결정의 확인 목록이 크게 줄어든 문서를 따로 표시한다
               gate.payload->'body_change' AS body_change
          ${approvalFrom}
          JOIN spec s ON s.id = sv.spec_id
     LEFT JOIN LATERAL (
            SELECT e.payload FROM event e
             WHERE e.type = ${NERV_EVENT.APPROVAL_REQUESTED} AND e.subject_id = a.id
               AND e.payload ? 'gate_tier'
             ORDER BY e.occurred_at DESC
             LIMIT 1) gate ON true
         ${approvalWhere}
           AND a.subject_type = 'spec_version' AND s.archived_at IS NULL
      ) x
      ORDER BY x.spec_key, x.can_approve DESC NULLS LAST, x.can_bulk_approve DESC NULLS LAST,
               x.requested_at, x.id
    `);
    return { items: rows };
  }

  async inboxGlobal(input: {
    /** 사람 전용 게이트의 축 — 판정은 표면이 아니라 여기다(D-05 · REQ-API-111) */
    actor: Actor;
    userId: string;
    /** 어휘는 `APPROVAL_INBOX_STATES` — 판정은 아래에서 한다(REQ-API-126) */
    state?: string | null;
    /**
     * 사람이 고른 프로젝트 — slug 또는 UUID. slug 는 조직 안에서만 유일하므로 `org` 로 좁힌다
     * (2026-09-27 · REQ-API-213). 내가 속한 프로젝트 가운데 하나로 풀리지 않으면 거절이다.
     */
    project?: string | null;
    /** `project` 의 조직 한정자(REQ-API-152 와 같은 뜻) */
    org?: string | null;
    /**
     * 프로젝트를 **id 로** 좁힌다 — 프로젝트 소속 받은 요청(EP-APR-05)이 이 축으로 들어온다.
     * slug 와 나란히 두는 이유: 전역 표면은 사람이 고른 slug 를 받고, 프로젝트 표면은
     * 가드가 이미 해소한 id 를 쥐고 있다(다시 해소하면 조직 경계 판정이 두 벌이 된다).
     */
    projectId?: string | null;
    /** 불투명 커서(§1.6) — 해독되지 않으면 처음부터다 */
    cursor?: string | null;
    limit?: string | number | null;
    /**
     * **유형**(2026-10-16 · 사람 결정 D3 · REQ-API-337) — 쉼표 목록 · 어휘는 `INBOX_KINDS`, 밖의 값은 400 이다. 비었으면
     * 거르지 않는다
     */
    kind?: string | null;
    /** 에이전트 세션이 사람에게 보여 주려고 읽는가(REQ-API-361) — `approvalsForSession` 만 넘긴다 */
    viaSessionId?: string | null;
  }): Promise<InboxPage> {
    if (input.viaSessionId == null) assertHuman(input.actor, 'inbox', '/inbox');
    const kinds =
      input.kind == null || input.kind.trim() === ''
        ? []
        : (assertVocab(
            input.kind
              .split(',')
              .map((k) => k.trim())
              .filter((k) => k !== ''),
            INBOX_KINDS,
            'kind',
          ) as InboxKind[]);
    const state = assertVocab(
      [input.state ?? 'pending'],
      APPROVAL_INBOX_STATES,
      'state',
    )[0] as ApprovalInboxState;
    const decided = state === 'decided';
    /** 결정 없이 만료된 것(2026-10-15 · REQ-API-304) — 처리됨처럼 끝난 목록이고, 만료 시각이 최근인 것이 위다 */
    const expired = state === 'expired';
    const limit = pageLimit(input.limit ?? undefined);
    /**
     * **정렬 방향이 탭마다 다르다** — 그리고 그 방향이 상한과 맞물려 결함이었다.
     *
     * 대기는 **오래 기다린 것이 위**다(REQ-WEB-024 — 그러지 않으면 오래된 요청이 새 요청
     * 밑에 묻힌다). 그런데 질의는 `requested_at DESC LIMIT 100` 으로 **가장 최근 100건**을
     * 집고 화면이 그것을 다시 오래된 순으로 세웠다. 실측 2026-09-24(120건 · 0~119시간 전):
     * **가장 오래 기다린 20건이 목록에서 통째로 빠졌다.** 화면이 존재하는 이유를 상한이
     * 정확히 뒤집고 있었고, 카드가 없으니 배지도 그것을 세지 않았다 — 나흘 묵은 결재가
     * 존재 자체로 안 보였다. 여기서 방향을 바로잡고 커서로 잇는다.
     *
     * 처리됨은 반대다 — **방금 결정한 것이 위**여야 한다(그 목록은 기록이고, 기록은 최근
     * 것부터 읽는다).
     */
    //
    // 대기의 **첫째 키는 누를 수 있는가**다(2026-09-25 · REQ-API-184) — 잠긴 카드는 뒤로 간다.
    // `can_approve` 는 위 SELECT 의 열 이름이다(대기 행에서는 늘 참·거짓 — 자격(`eligibleSql`)이
    // 참인 행만 오고 나머지 항은 NULL 을 만들지 않는다).
    const orderBy = decided
      ? sql`a.decided_at DESC, a.id DESC`
      : expired
        ? sql`expired_at DESC, a.id DESC`
        : sql`can_approve DESC, a.requested_at ASC, a.id ASC`;
    /**
     * **커서는 (정렬 키, id) 다**(§1.6 · REQ-API-124). 시각 하나로 seek 하면 같은 시각의
     * 행이 쪽 경계에 걸릴 때 남은 것이 어느 쪽에도 나오지 않는다 — 한 트랜잭션이 슬롯을
     * 여럿 세우는 T3 제출이 정확히 그 모양이라(같은 `requested_at`) 여기서는 드문 일이
     * 아니다. `id` 는 uuidv7 이라 같은 순간 안에서도 삽입 순서다.
     *
     * 시각은 **DB 가 준 텍스트 그대로** 싣는다(§1.6 · 2026-09-10). `Date` 로 왕복시키면
     * µs 가 ms 로 잘려 동률 판정(`=`)이 조용히 깨진다.
     */
    const cursor = decodeCursor(input.cursor ?? undefined);
    const cursorAt = cursorTimestamp(cursor?.[0]);
    const cursorRowId = cursorId(cursor?.[1]);
    const seekable = cursorAt !== null && cursorRowId !== null;
    // 대기 커서의 셋째 칸 — 잠긴 구역에 들어섰는가. 칸이 없는 옛 커서는 앞 구역으로 읽는다
    const cursorLocked = state === 'pending' && cursor?.[2] === 1;
    const approvalSeek = !seekable
      ? sql``
      : decided
        ? sql` AND (a.decided_at, a.id) < (${cursorAt}::timestamptz, ${cursorRowId}::uuid)`
        : expired
          ? sql` AND (${expiredAtSql()}, a.id) < (${cursorAt}::timestamptz, ${cursorRowId}::uuid)`
          : sql` AND (NOT COALESCE(${canApproveExpr(input.userId)}, false), a.requested_at, a.id)
                 > (${cursorLocked}::boolean, ${cursorAt}::timestamptz, ${cursorRowId}::uuid)`;
    // 질문은 늘 앞 구역이다 — 잠긴 구역에 들어선 커서 뒤에는 질문이 남아 있지 않다
    const questionSeek = !seekable
      ? sql``
      : cursorLocked
        ? sql` AND false`
        : sql` AND (q.asked_at, q.id) > (${cursorAt}::timestamptz, ${cursorRowId}::uuid)`;
    /**
     * **결정된 카드에는 판정을 싣지 않는다**(2026-09-24).
     *
     * 이 넷은 "내가 이것을 누를 수 있는가" 에 답하는 값이고 처리됨 카드에는 누를 것이
     * 없다 — 단추도 체크박스도 그리지 않는다(REQ-WEB-133). 그런데 `can_approve` 계열은
     * 카드마다 상관 서브쿼리를 넷 세우고, 그중 `otherApproverCountSql` 은 멤버십을 훑는다.
     * 아무도 읽지 않는 값을 목록 길이만큼 계산하고 있었다.
     *
     * 빼는 것이지 `false` 로 채우는 것이 아니다 — 거짓 값은 "누를 수 없다" 라는 **판정**으로
     * 읽히고, 화면의 폴백(`typeof card.can_approve === 'boolean'`)이 그것을 그대로 믿는다.
     * 없는 값은 없는 것으로 온다.
     *
     * `content_hash` 도 같다: stale 승인 차단(§2.3)이 결정 시점에 쓰는 지문이라 끝난
     * 카드에는 쓸 곳이 없다. 정족수 둘은 **남긴다** — T3 를 하나 승인하고 둘째를 기다리는
     * 중이라면 그 카드의 `1/2 승인` 은 처리됨에서도 사실이다.
     */
    const verdictColumns =
      decided || expired
        ? sql``
        : sql`${canApproveSql(input.userId)},
             ${canApproveReasonSql(input.userId)},
             -- 일괄 판정도 **서버가 한다**(REQ-API-163). 화면이 "정족수 1 이고 면제가
             -- 아니면 저위험" 을 다시 구현하면 두 벌이 되고, admin 완화가 낀 규칙은 두 벌이
             -- 되는 순간 한쪽만 고쳐진다 — can_approve 가 서버 판정인 이유와 같은 자리다.
             ${canBulkApproveSql(input.userId)},
             ${bulkBlockReasonSql(input.userId)},
             encode(sv.content_hash, 'hex') AS content_hash,
             -- **지연**(2026-10-15 · REQ-API-305) — 요청 뒤 2일을 넘겼다. 카드가 그 사실을 보이는 데 쓰는 값이고,
             -- 판정은 여기 한 곳이다(화면이 시간을 다시 재지 않는다)
             (a.requested_at <= now() - ${sqlSeconds(APPROVAL_ESCALATION_SECONDS)}) AS overdue,`;
    // **slug 만으로 거르지 않는다**(2026-09-27 · REQ-API-213). `p.slug = …` 는 두 조직의 같은
    // 이름을 함께 걸렀다 — 내가 속한 프로젝트 하나로 푼 뒤 id 로 거른다
    // `org` 만 오면 그 조직의 프로젝트 전부다(2026-09-27 · 사람 결정 N1 · REQ-API-217) — 알림 목록과
    // 같은 함수로 좁힌다
    const projectFilter =
      input.projectId != null
        ? sql` AND p.id = ${input.projectId}`
        : await scopeFilterSql(this.db, input.userId, {
            project: input.project ?? null,
            org: input.org ?? null,
          });
    const { approvalFrom, approvalWhere, questionFrom, questionWhere } = this.inboxConditions(
      input.userId,
      state,
      projectFilter,
      kinds,
      input.viaSessionId != null,
    );

    const { rows: approvals } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT a.id, a.subject_type::text AS subject_type, a.subject_id,
             a.decision::text AS decision, a.requested_at, a.decided_at, a.is_bypass,
             -- 커서가 이 값을 그대로 싣는다 — 표시용 열과 **따로 뽑는다**: 드라이버가 주는
             -- 표시 값의 정밀도에 커서를 매달면, 그 정밀도가 바뀌는 날 동률 판정이 깨진다
             ${decided ? sql`a.decided_at` : expired ? expiredAtSql() : sql`a.requested_at`}::text AS cursor_at,
             ${expired ? sql`${expiredAtSql()} AS expired_at,` : sql``}
             p.slug AS project_slug, p.name AS project_name, p.id AS project_id,
             -- **어느 조직의 일인가**(2026-09-24 · REQ-API-170). 이 목록은 조직을 가로지르는데
             -- 조직을 싣지 않아, 두 조직에 같은 slug 가 있으면 화면이 둘을 가를 수 없었다
             (SELECT o.slug FROM organization o WHERE o.id = p.org_id) AS org_slug,
             (SELECT o.name FROM organization o WHERE o.id = p.org_id) AS org_name,
             u.display_name AS requested_by,
             (a.requested_by_user_id = ${input.userId}) AS self_requested,
             a.assignee_role::text AS assignee_role,
             -- **결정에 남긴 말**(2026-09-24 · REQ-WEB-133). 거절 사유는 필수인데
             -- (REQ-WEB-022) 그 문장이 목록 어디에도 실리지 않아, 처리됨 탭에서 가장
             -- 궁금한 한 줄 — "내가 왜 거절했더라" — 을 읽을 길이 없었다.
             a.comment_md,
             ${verdictColumns}
             ${quorumColumnsSql()},
             s.key AS spec_key, s.title AS spec_title, sv.version_no,
             -- **무엇을 · 누가 · 왜**(2026-09-24 — UI/UX 검토 · REQ-API-177). 카드는 종류 이름과 대기
             -- 시간만 말했다 — 플랜·발견 카드는 대상조차 가리키지 않았고(critical 하향 승인이 무엇을
             -- 내리는지 모른 채 켜져 있었다), 스펙 카드는 몇 번째 버전인지·무엇이 왜 바뀌었는지·어느
             -- 세션이 이 결재 때문에 멈춰 있는지를 말하지 않았다. 이미 있는 행에서 잇기만 한다
             sv.change_summary_md,
             rs.hostname AS requested_hostname, rs.agent_type::text AS requested_agent_type,
             (rs.state = 'awaiting_input') AS session_waiting,
             pt.key AS task_key, pt.title AS task_title,
             f.id AS finding_id,
             f.title AS finding_title, f.severity::text AS finding_severity,
             -- **카드의 유형**(2026-10-16 · REQ-API-337) — 필터와 같은 식이다
             ${approvalKindSql()} AS kind,
             -- **에스컬레이션 카드**(2026-10-16 · 사람 결정 D3 · REQ-API-334) — 넘긴 처분의 원문(발견의 본문 · 근거 · 커밋)과 사유 ·
             -- 기다림. 사람은 요약이 아니라 원문을 보고 결정한다(spec-workflow §6.4)
             er.escalate_reason::text AS escalate_reason, er.blocking AS escalation_blocking,
             er.rationale_md AS escalation_rationale,
             CASE WHEN a.subject_type = 'escalation' THEN f.detail_md END AS finding_detail_md,
             CASE WHEN a.subject_type = 'escalation' THEN f.suggestion_md END AS finding_suggestion_md,
             CASE WHEN a.subject_type = 'escalation' THEN f.file_path END AS finding_file_path,
             CASE WHEN a.subject_type = 'escalation' THEN f.line_start END AS finding_line_start,
             CASE WHEN a.subject_type = 'escalation' THEN f.status::text END AS finding_status,
             CASE WHEN a.subject_type = 'escalation' THEN f.tags END AS finding_tags,
             CASE WHEN a.subject_type = 'escalation' THEN coalesce(er.commit_sha, frs.head_sha) END
               AS escalation_commit,
             CASE WHEN a.subject_type = 'escalation' THEN frs.branch END AS escalation_branch,
             ft.key AS finding_task_key, ftu.display_name AS finding_task_assignee,
             ecr.key AS escalation_cr_key, ecr.status::text AS escalation_cr_status,
             -- 처리됨 카드의 처분 — 결정 이벤트가 든다(카드의 결정 값은 승인 · 거절뿐이라 무엇으로 정했는지가 거기 있다)
             CASE WHEN a.subject_type = 'escalation' AND a.decision IS NOT NULL THEN
               (SELECT de.payload->>'resolution' FROM event de
                 WHERE de.type = ${NERV_EVENT.APPROVAL_DECIDED} AND de.subject_id = a.id
                 ORDER BY de.occurred_at DESC LIMIT 1) END AS escalation_resolution,
             -- 게이트 티어는 요청 이벤트의 payload 에 남는다(스펙 제출이 판정한 그 값).
             -- **근거도 함께 온다**(2026-09-26 · REQ-API-188 · spec-workflow §6.4) — 4축 합계 ·
             -- 축별 점수 · 티어를 올린 신호. 이 칸이 생기기 전의 요청에는 티어만 있다(칸은 NULL)
             gate.payload->>'gate_tier' AS gate_tier,
             (gate.payload->>'gate_score')::int AS gate_score,
             gate.payload->'gate_axes' AS gate_axes,
             gate.payload->'gate_signals' AS gate_signals,
             -- 신호의 근거 — 재시도 신호가 가리키는 에스컬레이션(2026-09-26 · REQ-API-189)
             gate.payload->'gate_evidence' AS gate_evidence,
             -- 직전 버전과 견준 크기 · 제목 · 요구사항(2026-10-08 · REQ-API-271) — 이 칸이 생기기 전의 요청은 NULL
             gate.payload->'body_change' AS body_change,
             -- **이 버전을 감싼 변경 요청**(2026-10-16 · 사람 결정 D1 · REQ-API-332) — 있으면 카드가 CR 카드가 된다. 결재는
             -- 그대로 이 한 장이다(같은 결재를 두 카드로 보이지 않는다)
             cr.id AS cr_id, cr.key AS cr_key, cr.status::text AS cr_status,
             crb.version_no AS cr_base_version_no, cr.planned_actions AS cr_planned_actions,
             cr.origin::text AS cr_origin,
             extract(epoch FROM (now() - a.requested_at))::int AS waiting_seconds
        ${approvalFrom}
        JOIN "user" u ON u.id = a.requested_by_user_id
   LEFT JOIN spec_version crb ON crb.id = cr.base_version_id
   LEFT JOIN spec s ON s.id = sv.spec_id
   LEFT JOIN agent_session rs ON rs.id = a.requested_by_session_id
   LEFT JOIN task pt ON pt.id = a.subject_id AND a.subject_type = 'plan'
   -- 발견 — critical 하향 카드는 대상이 발견이고, 에스컬레이션 카드는 넘긴 처분의 발견이다
   LEFT JOIN finding f ON f.id = CASE a.subject_type WHEN 'finding' THEN a.subject_id
                                                    WHEN 'escalation' THEN er.finding_id END
   LEFT JOIN review_session frs ON frs.id = f.last_session_id AND a.subject_type = 'escalation'
   LEFT JOIN task ft ON ft.id = frs.task_id
   LEFT JOIN "user" ftu ON ftu.id = ft.assignee_user_id
   LEFT JOIN LATERAL (
          SELECT e.payload FROM event e
           WHERE e.type = ${NERV_EVENT.APPROVAL_REQUESTED} AND e.subject_id = a.id
             AND e.payload ? 'gate_tier'
           ORDER BY e.occurred_at DESC
           LIMIT 1) gate ON true
       ${approvalWhere}${approvalSeek}
       ORDER BY ${orderBy}
       LIMIT ${limit + 1}
    `);

    // **CR 카드의 델타와 영향**(REQ-API-332 · spec-workflow §6.4 — 승인 카드에 반드시 보이는 것). 대기 카드만 센다 — 끝난
    // 카드에는 키만 있으면 된다(무엇을 결정했는지는 CR 상세가 그때의 기록으로 보인다)
    if (!decided && !expired) await this.withChangeRequestSummary(approvals);
    // **변경 요청으로 보낸 발견**(2026-10-16 · REQ-API-334) — CR 카드와 그 CR 의 planner 카드가 출처 발견 · 커밋을 보인다
    await this.withDriftFindings(approvals);

    if (decided || expired) {
      const { rows: counted } = await this.db.execute<{ total: number }>(sql`
        SELECT count(*)::int AS total ${approvalFrom} ${approvalWhere}
      `);
      return this.page(approvals, limit, counted[0]?.total ?? 0, false);
    }

    // 질문 카드 — 승인과 같은 줄에 선다. 에이전트가 답을 기다리며 멈춰 있고(awaiting_input),
    // 세션 신원 3요소와 경과 시간이 카드의 필수 표기다(REQ-WEB-008).
    const { rows: questions } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT q.id, 'question' AS subject_type, 'question' AS kind, q.id AS subject_id,
             NULL::text AS decision,
             q.asked_at AS requested_at, q.asked_at::text AS cursor_at,
             q.title, q.body_md, q.options, q.urgency::text AS urgency,
             p.slug AS project_slug, p.name AS project_name, p.id AS project_id,
             -- **어느 조직의 일인가**(2026-09-24 · REQ-API-170). 이 목록은 조직을 가로지르는데
             -- 조직을 싣지 않아, 두 조직에 같은 slug 가 있으면 화면이 둘을 가를 수 없었다
             (SELECT o.slug FROM organization o WHERE o.id = p.org_id) AS org_slug,
             (SELECT o.name FROM organization o WHERE o.id = p.org_id) AS org_name,
             u.display_name AS requested_by,
             se.hostname, se.agent_type::text AS agent_type, se.external_session_id,
             -- 답을 보낸 뒤 **그 세션으로 가는 길**(2026-09-26 · REQ-WEB-239) — 잘못 답했으면 거두는 길은
             -- 없고(에이전트가 1초 안에 받는다) 그 세션에 지시로 고쳐 말한다
             q.agent_session_id AS session_id,
             -- **출처는 카드의 절반이다.** 사람은 에이전트의 요약이 아니라 원문을 보고
             -- 판단하므로, 어느 문서·작업·발견에서 온 질문인지가 카드에 있어야 한다
             t.key AS task_key, s.key AS spec_key, q.finding_id, q.escalate::text AS escalate,
             extract(epoch FROM (now() - q.asked_at))::int AS waiting_seconds
        ${questionFrom}
        JOIN agent_session se ON se.id = q.agent_session_id
        JOIN "user" u ON u.id = se.user_id
   LEFT JOIN task t ON t.id = q.task_id
   LEFT JOIN spec s ON s.id = q.spec_id
       ${questionWhere}${questionSeek}
       ORDER BY q.asked_at ASC, q.id ASC
       LIMIT ${limit + 1}
    `);

    /**
     * **누를 수 있는 수를 따로 센다**(2026-09-25 · REQ-API-184 · 사람 결정 D2). 헤더 배지와 홈의
     * 인사("결정 N건이 밀려 있어요")가 `total` 을 쓰는 동안, 그 수에는 **내가 승인할 수 없는
     * 카드**가 섞였다 — 내 에이전트가 올린 스펙 · 내가 쓴 초안 · T3 에서 이미 승인하고 남은 칸.
     * 할 수 있는 것을 다 처리해도 숫자가 0 이 되지 않았고, 배지는 "내가 막고 있는 것" 을 뜻하지
     * 않게 됐다. 판정은 목록의 `can_approve` 와 **같은 식**이다(두 벌이면 한쪽만 고쳐진다).
     */
    const { rows: counted } = await this.db.execute<{
      total: number;
      actionable_total: number;
    }>(sql`
      SELECT (SELECT count(*) ${approvalFrom} ${approvalWhere})::int
           + (SELECT count(*) ${questionFrom} ${questionWhere})::int AS total,
             (SELECT count(*) ${approvalFrom} ${approvalWhere}
                AND ${canApproveExpr(input.userId)})::int
           + (SELECT count(*) ${questionFrom} ${questionWhere})::int AS actionable_total
    `);

    /**
     * 두 소스를 **같은 키로** 병합한다 — 둘 다 `(시각 ASC, id ASC)` 로 뽑혔으므로 합쳐
     * 다시 세우면 한 목록이 된다. 각각 `limit + 1` 을 가져왔으니 합친 것이 `limit` 보다
     * 많으면 다음 쪽이 있고, 아니면 양쪽이 다 바닥난 것이다.
     */
    const merged = [...approvals, ...questions].sort(compareByCursor);
    return {
      ...this.page(merged, limit, counted[0]?.total ?? 0, true),
      actionable_total: counted[0]?.actionable_total ?? 0,
      kind_counts: await this.kindCounts(input.userId, projectFilter),
    };
  }

  /**
   * **유형마다 대기 수**(2026-10-16 · 사람 결정 D3 · REQ-API-337) — 받은 요청의 유형 칸이 쓰는 수다. 리뷰 센터의 facet 과 같은
   * 뜻이다: "이 유형을 고르면 몇 건이 보이는가" 라 유형 필터를 빼고 같은 조건으로 센다. 사유가 있는 질문은 `question` 과
   * `escalation` 양쪽에 든다. 0 인 유형도 준다.
   */
  private async kindCounts(userId: string, projectFilter: SQL): Promise<Record<InboxKind, number>> {
    const { approvalFrom, approvalWhere, questionFrom, questionWhere } = this.inboxConditions(
      userId,
      'pending',
      projectFilter,
    );
    const { rows } = await this.db.execute<{ kind: string; n: number }>(sql`
      SELECT ${approvalKindSql()} AS kind, count(*)::int AS n ${approvalFrom} ${approvalWhere}
       GROUP BY 1
      UNION ALL
      SELECT 'question', count(*)::int ${questionFrom} ${questionWhere}
      UNION ALL
      SELECT 'escalation', count(*)::int ${questionFrom} ${questionWhere}
         AND q.escalate IS NOT NULL AND q.escalate <> 'no'
    `);
    const out = Object.fromEntries(INBOX_KINDS.map((k) => [k, 0])) as Record<InboxKind, number>;
    for (const row of rows) {
      if ((INBOX_KINDS as readonly string[]).includes(row.kind)) {
        out[row.kind as InboxKind] += row.n;
      }
    }
    return out;
  }

  /**
   * **변경 요청으로 보낸 발견**(2026-10-16 · 사람 결정 · REQ-API-334) — CR 카드(스펙 결재)와 그 CR 의 planner 카드(에스컬레이션)가
   * "구현이 스펙을 바꿨다" 의 출처를 보인다: 그 CR 로 보낸 발견마다 제목 · 심각도 · 커밋. 끝난 카드에도 준다(무엇이 그 CR 을
   * 열었는지는 결정 뒤에도 사실이다). planner 카드에는 초안이 아직 승인본과 같은지(`escalation_cr_unchanged`)도 준다 — 그동안은
   * 검토를 요청할 수 없다(REQ-API-333). 초안 버전의 id 도 준다 — 고친 초안이면 카드에서 바로 검토를 요청한다(2026-12-03 ·
   * REQ-API-360). 검토 중인 CR 의 planner 카드는 목록에서 빠지므로 그 상태의 단추는 없다.
   */
  private async withDriftFindings(cards: Record<string, unknown>[]): Promise<void> {
    for (const card of cards) {
      const crKey =
        typeof card['cr_key'] === 'string'
          ? card['cr_key']
          : typeof card['escalation_cr_key'] === 'string'
            ? card['escalation_cr_key']
            : null;
      if (crKey === null) continue;
      const { rows } = await this.db.execute<{
        id: string;
        title: string;
        severity: string;
        status: string;
        commit_sha: string | null;
        unchanged: boolean;
        spec_key: string;
        version_id: string;
        version_no: number;
        base_version_no: number;
      }>(sql`
        SELECT DISTINCT ON (f.id) f.id, f.title, f.severity::text AS severity, f.status::text AS status,
               coalesce(r.commit_sha, rs.head_sha) AS commit_sha,
               (d.content_hash = b.content_hash) AS unchanged, s.key AS spec_key,
               d.id AS version_id,
               d.version_no, b.version_no AS base_version_no
          FROM change_request c
          JOIN spec s ON s.id = c.spec_id
          JOIN spec_version d ON d.id = c.proposed_version_id
          JOIN spec_version b ON b.id = c.base_version_id
          JOIN resolution r ON r.change_request_id = c.id AND r.kind = 'escalated'
          JOIN finding f ON f.id = r.finding_id
     LEFT JOIN review_session rs ON rs.id = f.last_session_id
         WHERE c.project_id = ${String(card['project_id'])} AND c.key = ${crKey}
         ORDER BY f.id, r.created_at DESC
         LIMIT ${CR_CARD_DELTA_LINES}
      `);
      if (rows.length === 0) continue;
      card['cr_findings'] = rows.map((r) => ({
        id: r.id,
        title: r.title,
        severity: r.severity,
        status: r.status,
        commit_sha: r.commit_sha,
      }));
      if (card['subject_type'] === 'escalation') {
        const first = rows[0]!;
        card['escalation_cr_unchanged'] = first.unchanged;
        card['escalation_cr_spec_key'] = first.spec_key;
        card['escalation_cr_version_no'] = Number(first.version_no);
        card['escalation_cr_version_id'] = first.version_id;
        card['escalation_cr_base_version_no'] = Number(first.base_version_no);
      }
    }
  }

  /**
   * 목록을 §1.6 봉투로 접는다 — **총계를 함께 주는 이유**가 있다.
   *
   * 쪽을 나누는 순간 "목록 길이 = 전체 수" 가 깨지는데, 받은 요청은 그 수를 세 자리에서
   * 쓴다(헤더 배지 · 홈의 인사 · "받은 요청 전체 N건"). 별도 엔드포인트로 세면 출처가
   * 둘이 되고, 배지와 목록이 어긋나면 지울 수 없는 숫자가 남는다(REQ-WEB-035 가 알림에서
   * 적어 둔 그 교훈이다). 같은 질의에서 같은 조건으로 센다.
   *
   * `cursor_at` 은 **응답에서 걷는다**: 커서는 불투명해야 하고(§1.6), 조각을 내보이면
   * 클라이언트가 그것을 읽기 시작하면서 구조가 사실상 계약이 된다.
   */
  private page(
    rows: Record<string, unknown>[],
    limit: number,
    total: number,
    /** 대기 목록이면 커서가 잠긴 구역에 들어섰는지를 셋째 칸으로 싣는다(REQ-API-184) */
    lockAware: boolean,
  ): InboxPage {
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    const next =
      rows.length > limit && last !== undefined
        ? encodeCursor([
            String(last['cursor_at']),
            String(last['id']),
            ...(lockAware ? [lockRank(last)] : []),
          ])
        : null;
    for (const row of items) delete row['cursor_at'];
    return { items, next_cursor: next, total };
  }

  /**
   * **CR 카드의 요약**(2026-10-16 · REQ-API-332) — 델타의 수와 앞의 몇 줄 · 영향의 수 · 고른 제안의 수. 판정은 CR 서비스의
   * 영향 함수 한 곳이다(CR 상세 · EP-SPEC-31 과 같은 값). 한 쪽(쪽 상한)만큼만 센다.
   */
  private async withChangeRequestSummary(cards: Record<string, unknown>[]): Promise<void> {
    for (const card of cards) {
      if (typeof card['cr_id'] !== 'string') continue;
      const { rows } = await this.db.execute<{ base_version_id: string; spec_id: string }>(sql`
        SELECT base_version_id, spec_id FROM change_request WHERE id = ${card['cr_id']}
      `);
      const cr = rows[0];
      if (cr === undefined) continue;
      const impact = await changeRequestImpact(this.db, {
        projectId: String(card['project_id']),
        specId: cr.spec_id,
        baseVersionId: cr.base_version_id,
        proposedVersionId: String(card['subject_id']),
      });
      const items = [
        ...impact.delta.added.map((d) => ({ kind: 'added', ref: d.ref, statement: d.statement })),
        ...impact.delta.modified.map((d) => ({ kind: 'modified', ref: d.ref, statement: d.after })),
        ...impact.delta.removed.map((d) => ({
          kind: 'removed',
          ref: d.ref,
          statement: d.statement,
        })),
      ];
      // **고른 적이 없으면(NULL) 기본값이 할 일이다**(2026-10-16 사람 결정 · REQ-API-351) — 카드는 "승인하면 무엇이 만들어지나" 를
      // 그 수로 보인다. 고른 것은 빈 선택이어도 그대로다
      const raw = card['cr_planned_actions'];
      const chosen = raw !== null && raw !== undefined;
      const planned = (chosen ? raw : defaultActions(impact)) as Record<string, unknown>;
      const count = (v: unknown): number => (Array.isArray(v) ? v.length : 0);
      card['cr_delta'] = {
        added: impact.counts.added,
        modified: impact.counts.modified,
        removed: impact.counts.removed,
        // 카드는 앞의 다섯 줄만 그린다 — 나머지는 CR 상세의 델타다
        items: items.slice(0, CR_CARD_DELTA_LINES),
      };
      card['cr_impact'] = {
        tasks: impact.counts.tasks,
        claims: impact.counts.claims,
        affected_claims: impact.counts.affected_claims,
        referencing: impact.counts.referencing,
        suggestions:
          impact.suggestions.derive.length +
          impact.suggestions.reverify.length +
          impact.suggestions.cancel.length,
        // 보관 제안은 기본값에 들지 않는다 — 카드가 "보관은 CR 화면에서 고른다" 를 그 수로 적는다
        cancel_suggestions: impact.suggestions.cancel.length,
      };
      card['cr_planned'] = {
        chosen,
        derive: count(planned['derive']),
        reverify: count(planned['reverify']),
        cancel: count(planned['cancel']),
      };
      delete card['cr_planned_actions'];
    }
  }

  /** EP-APR-02 — 카드 하나의 전량(대상 원문 포함). 결정 화면이 이걸로 렌더한다. */
  async detail(input: {
    approvalId: string;
    userId: string;
    /** 사람 전용 게이트의 축 — 판정은 표면이 아니라 여기다(D-05 · REQ-API-111) */
    actor: Actor;
  }): Promise<Record<string, unknown>> {
    assertHuman(input.actor, 'inbox', '/inbox');
    const { rows } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT a.id, a.project_id, a.subject_type::text AS subject_type, a.subject_id,
             a.decision::text AS decision, a.comment_md, a.requested_at, a.decided_at,
             a.is_bypass, a.bypass_reason,
             p.slug AS project_slug, u.display_name AS requested_by,
             -- 누가 결정했는가 — 받은 요청이 "찾던 카드는 이미 처리됐다" 를 말할 때 쓴다(REQ-WEB-204)
             (SELECT du.display_name FROM "user" du WHERE du.id = a.decided_by_user_id) AS decided_by,
             (a.requested_by_user_id = ${input.userId}) AS self_requested,
             a.assignee_role::text AS assignee_role,
             ${canApproveSql(input.userId)},
             ${canApproveReasonSql(input.userId)},
             ${quorumColumnsSql()},
             s.key AS spec_key, s.title AS spec_title, sv.version_no, sv.body_md,
             sv.change_summary_md, encode(sv.content_hash, 'hex') AS content_hash
        FROM approval a
        JOIN project p ON p.id = a.project_id
        JOIN "user" u ON u.id = a.requested_by_user_id
   LEFT JOIN spec_version sv ON sv.id = a.subject_id AND a.subject_type = 'spec_version'
   LEFT JOIN spec s ON s.id = sv.spec_id
   LEFT JOIN agent_session owner ON owner.id = sv.author_session_id
       WHERE a.id = ${input.approvalId}
         AND EXISTS (
           SELECT 1 FROM membership m
            WHERE m.user_id = ${input.userId} AND m.org_id = p.org_id
              AND (m.project_id IS NULL OR m.project_id = p.id)
         )
    `);
    const approval = rows[0];
    if (approval === undefined) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.approval.not_found'), {
        kind: 'not_found',
        approval_id: input.approvalId,
      });
    }
    return approval;
  }

  /**
   * `nerv_approval_list` — **세션에서 사람에게 보여 줄 결재 카드**(2026-12-24 사람 결정 · REQ-API-361).
   *
   * 받은 요청(EP-APR-05)과 같은 목록 · 같은 판정이고 질문만 뺀다(질문은 `nerv_question_list`). REST 의 받은 요청은
   * 그대로 사람 전용이다. 스펙 카드는 본문 대신 `spec_key` · `version_no` 를 준다 — 원문은 `nerv_spec_get` 으로 읽는다.
   */
  async approvalsForSession(input: {
    actor: Actor;
    projectId: string;
    userId: string;
    sessionId: string;
    kind?: string | null;
    cursor?: string | null;
    limit?: number | null;
  }): Promise<Omit<InboxPage, 'kind_counts'>> {
    const { kind_counts: _counts, ...page } = await this.inboxGlobal({
      actor: input.actor,
      userId: input.userId,
      projectId: input.projectId,
      kind: input.kind ?? null,
      cursor: input.cursor ?? null,
      limit: input.limit ?? null,
      viaSessionId: input.sessionId,
    });
    return {
      ...page,
      items: page.items.map((card) => ({
        ...card,
        web_url: this.specs.inboxUrl(String(card['id'])),
      })),
    };
  }

  /**
   * `nerv_approval_decide` — **세션에서 사람이 대답한 결정**(2026-12-24 사람 결정 · REQ-API-362).
   *
   * 판정은 웹의 결정과 한 벌이다(`decideInTx`). 여기서 더하는 것은 화면이 하던 두 가지다: 스펙 승인에는 본 지문이
   * 필수이고, 거절 · 코멘트에는 말이 필수다. 결정한 사람은 토큰의 주인이고 그 세션을 거쳤다고 남는다.
   */
  async decideForSession(input: {
    projectId: string;
    approvalId: string;
    userId: string;
    sessionId: string;
    decision?: string | null;
    comment?: string | null;
    seenContentHash?: string | null;
    resolution?: string | null;
  }): Promise<DecideResult & { web_url: string }> {
    const invalid = (field: string, reason: string): NervError =>
      new NervError(NERV_ERROR.PRECONDITION, msg('error.mcp.invalid_input'), {
        kind: 'invalid_input',
        field,
        reason,
      });
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input.approvalId)) {
      throw invalid('approval_id', 'not_uuid');
    }
    // 처분과 결정은 배타다 — 둘 다 오면 어느 쪽이 사람의 대답인지 알 수 없다
    if ((input.decision == null) === (input.resolution == null)) {
      throw invalid('decision', 'decision_or_resolution');
    }
    // 처분이면 결정 값은 처분에서 따라온다(`decideInTx`) — 자리만 채운다
    const decision = assertVocab(
      [input.decision ?? 'comment'],
      approvalDecision.enumValues,
      'decision',
    )[0] as ApprovalDecision;
    const comment = (input.comment ?? '').trim();
    if (decision !== 'approve' && comment === '') throw invalid('comment', 'required');

    const decided = await this.events.transact(async (tx, emit) => {
      if (decision === 'approve' && input.seenContentHash == null) {
        const { rows } = await tx.execute<{ subject_type: string }>(sql`
          SELECT subject_type::text AS subject_type FROM approval
           WHERE id = ${input.approvalId} AND project_id = ${input.projectId}
        `);
        if (rows[0]?.subject_type === 'spec_version')
          throw invalid('seen_content_hash', 'required');
      }
      return this.decideInTx(tx, emit, {
        projectId: input.projectId,
        approvalId: input.approvalId,
        userId: input.userId,
        decision,
        ...(comment === '' ? {} : { comment }),
        seenContentHash: input.seenContentHash?.toLowerCase() ?? null,
        resolution: input.resolution ?? null,
        viaSessionId: input.sessionId,
      });
    });
    return { ...decided, web_url: this.specs.inboxUrl(input.approvalId) };
  }

  /** 결정 경로가 프로젝트를 스스로 찾을 수 있게 — 전역 라우트는 경로에 프로젝트가 없다. */
  async projectOfApproval(approvalId: string): Promise<string> {
    const { rows } = await this.db.execute<{ project_id: string }>(
      sql`SELECT project_id FROM approval WHERE id = ${approvalId}`,
    );
    const projectId = rows[0]?.project_id;
    if (projectId === undefined) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.approval.not_found'), {
        kind: 'not_found',
        approval_id: approvalId,
      });
    }
    return projectId;
  }

  /**
   * EP-QST-01 — 질문 목록(프로젝트 소속). 기본은 `open` 이다.
   *
   * **어휘 판정이 여기 있다**(REQ-API-126). 예전에는 표면이 `status === 'answered' ? … : 'open'`
   * 로 접어, `?status=cancelled` 가 **열린 질문 목록을 200 으로** 돌려줬다 — REQ-API-109 가
   * 만든 상태를 조회할 길이 없으면서 물어본 쪽은 걸러진 목록이라고 믿는다.
   * 시그니처를 `string` 으로 넓히는 것이 요점이다: 리터럴 유니온은 컴파일러를 막지
   * **호출자(HTTP·MCP)를 막지 않는다.**
   */
  async questions(input: {
    projectId: string;
    status?: string | null;
  }): Promise<Record<string, unknown>[]> {
    const status = assertVocab(
      [input.status ?? 'open'],
      questionStatus.enumValues,
      'status',
    )[0] as string;
    const { rows } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT q.id, q.title, q.body_md, q.options, q.urgency::text AS urgency,
             q.status::text AS status, q.answer_key, q.answer_md, q.asked_at, q.answered_at,
             se.hostname, se.agent_type::text AS agent_type, se.external_session_id,
             u.display_name AS asked_by, t.key AS task_key, s.key AS spec_key,
             q.agent_session_id AS session_id,
             q.finding_id, q.escalate::text AS escalate,
             extract(epoch FROM (now() - q.asked_at))::int AS waiting_seconds
        FROM question q
        JOIN agent_session se ON se.id = q.agent_session_id
        JOIN "user" u ON u.id = se.user_id
   LEFT JOIN task t ON t.id = q.task_id
   LEFT JOIN spec s ON s.id = q.spec_id
       WHERE q.project_id = ${input.projectId} AND q.status = ${status}::question_status
       ORDER BY q.asked_at DESC
    `);
    return rows;
  }

  /**
   * EP-APR-03 결정 — **사람 전용**이다.
   *
   * stale 승인 차단이 여기 있다: 카드를 연 시점의 content_hash 를 함께 받아 결정 시점의 것과
   * 비교한다. 다르면 거부한다 — 사람이 본 것과 승인되는 것이 달라지는 순간이 승인 게이트가
   * 형식이 되는 지점이다(승인 만료 윈도우·스테일 승인 거부 — agent-integration §2.2 근거).
   */
  async decide(input: {
    /** 사람 전용 게이트의 축 — 판정은 표면이 아니라 여기다(D-05 · REQ-API-111) */
    actor: Actor;
    projectId: string;
    approvalId: string;
    userId: string;
    decision: ApprovalDecision;
    comment?: string;
    /** 카드를 연 시점의 내용 지문. 없으면 검사하지 않는다(코멘트 결정 등) */
    seenContentHash?: string | null;
    /**
     * 일괄의 한 건인가(EP-APR-06). **감사가 셀 수 있어야 하는 사실**이라 결정 이벤트에 싣는다 —
     * 일괄 승인은 본문을 열지 않고 누르는 조작이고, 그것이 얼마나 일어나는지 셀 수 없으면
     * 반사적 승인(OWASP ASI09 가 지목한 consent fatigue)은 감사에서 단건과 구별되지 않는다.
     */
    batchId?: string;
    /** 변경 요청 승인과 함께 할 일(2026-10-16 · REQ-API-331) — 승인 결정에서만 받는다 */
    crActions?: CrActions | null;
    /** 에스컬레이션 카드의 처분 — `fix` · `wont_fix` · `dismissed`(2026-10-16 · 사람 결정 D3 · REQ-API-336) */
    resolution?: string | null;
  }): Promise<DecideResult> {
    // 어휘의 정본은 `@nerv/schema` 다 — 모르는 값은 거절이지 500 이 아니다(REQ-API-112)
    const decision = assertVocab([input.decision], approvalDecision.enumValues, 'decision')[0];
    assertHuman(input.actor, 'inbox_decide', '/inbox');
    return this.events.transact((tx, emit) =>
      this.decideInTx(tx, emit, { ...input, decision: decision as ApprovalDecision }),
    );
  }

  /**
   * 결정 한 건 — **남의 트랜잭션 안에서**. 바로 승인(REQ-API-287)은 제출과 이 결정을 한 트랜잭션으로
   * 묶는다. 판정(자격 · 지시자≠승인자 · 한 사람 한 번 · stale · 정족수)은 여기 한 벌이다.
   *
   * 사람 전용 게이트는 부르는 쪽이 이미 지났다 — `decide()` 는 사람만, `approveDirect()` 는 사람 또는
   * 세션에서 사람이 대답한 승인(`viaSessionId`), `decideForSession()` 은 세션에서 사람이 대답한 결정만 여기 온다.
   */
  private async decideInTx(
    tx: Parameters<Parameters<NervDb['transaction']>[0]>[0],
    emit: Parameters<Parameters<EventService['transact']>[0]>[1],
    input: {
      projectId: string;
      approvalId: string;
      userId: string;
      decision: ApprovalDecision;
      comment?: string;
      seenContentHash?: string | null;
      batchId?: string;
      /** 검토 요청과 한 번에 내린 결정인가(바로 승인 · REQ-API-287) — 감사가 셀 수 있게 남긴다 */
      direct?: boolean;
      /** 에이전트 세션에서 사람이 대답으로 승인했으면 그 세션(REQ-API-291) */
      viaSessionId?: string | null;
      /** 변경 요청 승인과 함께 할 일(REQ-API-331) */
      crActions?: CrActions | null;
      /** 에스컬레이션 카드의 처분(2026-10-16 · REQ-API-336) — 그 카드에만 받는다 */
      resolution?: string | null;
    },
  ): Promise<DecideResult> {
    // **고른 제안은 승인에만 붙는다** — 거절 · 코멘트에 실려 오면 조용히 버리지 않고 거절한다(§1.4e)
    if (input.crActions != null && input.decision !== 'approve') {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.cr.actions_without_cr'), {
        kind: 'invalid_input',
        field: 'cr_actions',
        reason: 'not_approve',
      });
    }
    const { rows } = await tx.execute<{
      id: string;
      subject_type: string;
      subject_id: string;
      requested_by_user_id: string;
      requested_by_session_id: string | null;
      assignee_user_id: string | null;
      assignee_role: string | null;
      decision: string | null;
      content_hash: string | null;
      author_user_id: string | null;
      author_owner_user_id: string | null;
      subject_status: string | null;
      submitted_at: string | null;
    }>(sql`
      SELECT a.id, a.subject_type::text AS subject_type, a.subject_id,
             a.requested_by_user_id, a.requested_by_session_id,
             a.assignee_user_id, a.assignee_role::text AS assignee_role,
             a.decision::text AS decision,
             encode(sv.content_hash, 'hex') AS content_hash,
             sv.author_user_id, owner.user_id AS author_owner_user_id,
             sv.status::text AS subject_status, sv.submitted_at::text AS submitted_at
        FROM approval a
   LEFT JOIN spec_version sv ON sv.id = a.subject_id AND a.subject_type = 'spec_version'
   LEFT JOIN agent_session owner ON owner.id = sv.author_session_id
       WHERE a.id = ${input.approvalId} AND a.project_id = ${input.projectId}
       FOR UPDATE OF a
    `);
    const approval = rows[0];
    if (approval === undefined) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.approval.not_found'), {
        kind: 'not_found',
      });
    }
    // **이 결재를 내릴 수 있는 사람인가**(EP-APR-03 "지정 승인자·해당 역할 큐").
    //
    // 예전에는 이 문이 "사람인가" 하나였다 — 전역 경로(`/api/v1/approvals/...`)라
    // 프로젝트 가드가 소속을 채우지 않고 지나가고, 서비스는 멤버십만 확인했다.
    // 그래서 `viewer` 도 스펙 승인을 확정할 수 있었다(그 다음은 문서가 approved 다).
    await this.assertMayDecide(
      input.projectId,
      input.userId,
      approval.assignee_user_id,
      approval.assignee_role,
      approval.subject_type,
    );

    if (approval.decision !== null) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.approval.already_decided'), {
        kind: 'already_decided',
        decision: approval.decision,
      });
    }

    // **에스컬레이션 카드의 결정은 그 발견의 처분이다**(2026-10-16 · 사람 결정 D3 · REQ-API-336). 승인 · 거절이 아니라 고칠 것 ·
    // 유예 · 기각 가운데 하나이고 근거가 필수다 — 결재 행의 결정 값은 처분에서 따라온다(고칠 것은 `approve`, 유예 · 기각은 `reject`).
    // 다른 결재에 처분이 실려 오면 조용히 버리지 않고 거절한다(§1.4e)
    if (approval.subject_type !== 'escalation' && input.resolution != null) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.mcp.invalid_input'), {
        kind: 'invalid_input',
        field: 'resolution',
        reason: 'not_escalation',
      });
    }
    let decision = input.decision;
    let escalationResolution: EscalationResolution | null = null;
    if (approval.subject_type === 'escalation') {
      escalationResolution = assertVocab(
        [input.resolution ?? ''],
        ESCALATION_RESOLUTIONS,
        'resolution',
      )[0] as EscalationResolution;
      if ((input.comment ?? '').trim() === '') {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.review.rationale_required'), {
          kind: 'missing_rationale',
        });
      }
      decision = escalationResolution === 'fix' ? 'approve' : 'reject';
      await this.decideEscalationInTx(tx, emit, {
        projectId: input.projectId,
        resolutionId: approval.subject_id,
        resolution: escalationResolution,
        comment: (input.comment ?? '').trim(),
        userId: input.userId,
        viaSessionId: input.viaSessionId ?? null,
      });
    }

    // **만료된 자리는 결정하지 않는다**(2026-10-15 · REQ-API-304). 만료는 결재 행에 결정을 쓰지 않으므로 위 검사를
    // 지난다 — 낡은 화면 · 알림 링크에서 누른 승인이 초안이 된 문서의 자리에 결정만 남기고 아무것도 옮기지 않는다.
    // 만료와 결정이 겹치면 이 행의 잠금이 둘을 차례로 지나게 하고 늦은 쪽이 여기서 만료를 본다
    if (approval.subject_type === 'spec_version') {
      const { rows: closed } = await tx.execute<{ expired: boolean }>(sql`
        SELECT ${expiredInRoundSql()} AS expired FROM approval a WHERE a.id = ${input.approvalId}
      `);
      if (closed[0]?.expired === true) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.approval.expired'), {
          kind: 'approval_expired',
        });
      }
    }

    // stale 승인 차단 — 사람이 본 것과 승인되는 것이 같아야 한다
    if (
      input.seenContentHash != null &&
      approval.content_hash !== null &&
      input.seenContentHash !== approval.content_hash
    ) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.approval.content_changed'), {
        kind: 'stale_approval',
        seen: input.seenContentHash,
        current: approval.content_hash,
      });
    }

    // **지시자≠승인자는 세 축이다**(2026-09-07 · REQ-API-136 · spec-workflow §2.3).
    //
    // 요청자만 비교하던 동안 구멍이 하나 있었다: 작성자가 남에게 제출을 부탁하면 요청자는
    // 그 남이 되고, 작성자는 자기 초안을 자기 손으로 승인할 수 있었다. 에이전트가 쓴
    // 초안도 같다 — 그 세션의 소유자가 승인하면 사람이 검토한 것이 아니라 자기가 시킨
    // 것을 자기가 통과시킨 것이다(D-01 이 막으려는 바로 그것).
    //
    // approve 에만 적용한다 — 코멘트·거절은 요청자도 작성자도 할 수 있다.
    // 에스컬레이션은 지시자≠승인자를 보지 않는다(`canApproveExpr` 와 같은 규칙 · 2026-10-16 · 사람 결정 D3)
    const selfKind =
      approval.subject_type === 'escalation' ? null : selfKindOf(approval, input.userId);
    if (decision === 'approve' && selfKind !== null) {
      await this.assertSelfApprovalAllowed(tx, input.projectId, input.userId, approval, selfKind);
    }
    const selfApprove = selfKind !== null && decision === 'approve';

    // **한 사람은 한 번**(2026-09-07 · REQ-API-140). 정족수가 "서로 다른 사용자 2인" 인데
    // 같은 사람이 슬롯 둘을 채우면 그 게이트는 이름만 남는다. 라운드 경계는
    // `submitted_at` 이라, 거절 뒤 다시 제출하면 옛 승인은 세지 않는다.
    if (decision === 'approve' && approval.subject_type !== 'escalation') {
      const { rows: mine } = await tx.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM approval prev
         WHERE prev.subject_type = ${approval.subject_type}
           AND prev.subject_id = ${approval.subject_id}
           AND prev.decision = 'approve' AND prev.decided_by_user_id = ${input.userId}
           AND NOT prev.is_bypass
           AND (${approval.submitted_at}::timestamptz IS NULL
                OR prev.decided_at >= ${approval.submitted_at}::timestamptz)
      `);
      if ((mine[0]?.n ?? 0) > 0) {
        throw new NervError(NERV_ERROR.FORBIDDEN, msg('error.approval.already_approved'), {
          kind: 'already_approved',
          subject_id: approval.subject_id,
        });
      }
    }

    await tx.execute(sql`
      UPDATE approval
         SET decision = ${decision}::approval_decision,
             comment_md = ${input.comment ?? null},
             decided_at = now(),
             assignee_user_id = COALESCE(assignee_user_id, ${input.userId}),
             -- **누른 사람은 여기 남는다**(2026-09-24 · 마이그레이션 0029). 바로 위의
             -- assignee_user_id 로 겸할 수 없다: 지정 카드를 admin 이 대신 결정하면
             -- COALESCE 가 지정된 사람을 지키므로 그 열은 **결정자가 아닌 사람**을
             -- 가리킨 채 남는다. 처리됨 탭이 그 열을 읽는 동안 admin 은 자기가 내린
             -- 결정을 못 보고, 지정된 사람은 자기가 내리지 않은 결정을 봤다.
             decided_by_user_id = ${input.userId}
       WHERE id = ${input.approvalId}
    `);

    // **결정은 대상을 움직여야 한다**(2026-08-31 — 사람 보고 · REQ-API-063).
    //
    // 예전에는 여기서 결재 행만 고치고 끝냈다. 그래서 받은편지함에서 스펙을 거절하면
    // 결재는 사라지는데(`decision IS NOT NULL`) **문서는 `in_review` 에 갇혔다** —
    // 가변 구간은 draft 하나뿐이라(D-02) 고칠 수도, 다시 제출할 수도 없는 상태다.
    // 실측(sudoku 2026-08-31): 거절 2건, 둘 다 `in_review` 로 남아 있었다.
    //
    // **같은 트랜잭션이다.** 웹이 두 번 부르게 하면 그 사이의 실패가 정확히 이 상태를
    // 다시 만들고, 판정이 표면으로 새어 나간다(D-05).
    // **고른 제안을 CR 에 남긴다**(2026-10-16 · REQ-API-331) — 정족수가 차기 전의 승인이 고른 것도 남아 마지막 승인이 그것을
    // 한다. 문서를 옮기기(아래) 전에 남겨야 이 승인이 정족수를 채울 때 바로 쓰인다
    if (input.crActions != null) {
      if (approval.subject_type !== 'spec_version') {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.cr.actions_without_cr'), {
          kind: 'invalid_input',
          field: 'cr_actions',
          reason: 'no_change_request',
        });
      }
      await planChangeRequestInTx(tx, approval.subject_id, input.crActions);
    }
    const quorum = await this.applyToSubject(tx, emit, { ...input, decision }, approval);

    // **결정을 요청한 세션에게 돌려준다**(2026-09-07 · REQ-API-133 · FR-11).
    //
    // 이 자리는 오래 결재 행만 고쳤다. 그래서 A3 승인을 기다리는 에이전트는 승인이 나도
    // **영영 듣지 못했다** — 서버→세션 방향의 보장 채널은 하트비트 하나인데(§2.4) 결재
    // 결정이 거기 실리지 않았기 때문이다. 실데이터 결재 11건 중 4건이 세션 기원이었다.
    //
    // 깨우는 조건이 둘 더 있다: **다른 대기 사유가 남아 있으면 깨우지 않는다.** 열린
    // blocking 질문이나 아직 결정되지 않은 다른 결재가 있으면 그 세션은 여전히 사람을
    // 기다리는 중이고, 여기서 `active` 로 돌려놓으면 S5 는 일하고 있는 세션으로 그린다.
    if (approval.requested_by_session_id !== null) {
      await this.wakeWaitingSession(tx, approval.requested_by_session_id, [input.approvalId]);
    }

    // 요청의 그림자 알림을 함께 닫는다 — 받은 요청 배지만 줄고 알림 배지는 남던 자리(REQ-API-176)
    await closeRequestNotifications(tx, 'approval', input.approvalId);

    await emit({
      // **결재는 결재다**(2026-09-07 · REQ-API-128). 대상이 질문이든 스펙이든 이 자리가
      // 남기는 사실은 "결재가 결정됐다" 이고, 질문에 답한 사실은 `QuestionService` 가
      // 자기 자리에서 남긴다 — 하나의 이름이 둘을 가리키면 어느 쪽도 셀 수 없다.
      type: NERV_EVENT.APPROVAL_DECIDED,
      projectId: input.projectId,
      subjectType: 'approval',
      subjectId: input.approvalId,
      actorUserId: input.userId,
      // 세션에서 사람이 대답한 승인이면 그 세션을 거쳤다는 사실이 남는다 — 결정한 사람은 그대로 그 사람이다
      actorSessionId: input.viaSessionId ?? null,
      isAgent: input.viaSessionId != null,
      toState: decision,
      // **자기 승인은 그 사실을 남긴다.** 규칙의 예외를 허용하는 것과 그것을 감추는 것은
      // 다른 일이다 — 감사가 나중에 "이 결재는 한 사람이 양쪽에 섰다" 를 셀 수 있어야 한다.
      payload: {
        decision,
        subject_type: approval.subject_type,
        subject_id: approval.subject_id,
        // 에스컬레이션 카드의 처분 — 넘긴 세션이 하트비트의 `approval_decided` 로 읽는다(2026-10-16 · REQ-API-336)
        ...(escalationResolution === null ? {} : { resolution: escalationResolution }),
        ...(selfApprove ? { self_approved: true, self_kind: selfKind } : {}),
        ...(input.batchId === undefined ? {} : { bulk: true, batch_id: input.batchId }),
        ...(input.direct === true ? { direct: true } : {}),
        ...(input.viaSessionId == null ? {} : { via: 'agent_session' }),
      },
    });

    // **이 승인이 변경 요청을 확정했으면 함께 한 일을 돌려준다**(2026-10-16 사람 결정 · REQ-API-351) — 카드에서 고르지 않고 승인한
    // 사람(과 에이전트)이 기본값으로 무엇이 만들어졌는지를 그 자리에서 안다. 정족수가 차지 않았으면 아직 없다
    const changeRequest =
      approval.subject_type === 'spec_version' &&
      decision === 'approve' &&
      (quorum === null || quorum.satisfied)
        ? await changeRequestOutcomeOfVersion(tx, input.projectId, approval.subject_id)
        : null;

    return {
      decision,
      subject_type: approval.subject_type,
      subject_id: approval.subject_id,
      ...(escalationResolution === null ? {} : { resolution: escalationResolution }),
      ...(quorum === null ? {} : { quorum }),
      ...(selfApprove ? { self_approved: true } : {}),
      ...(changeRequest === null ? {} : { change_request: changeRequest }),
    };
  }

  /**
   * **에스컬레이션 카드의 처분을 그 발견에 적용한다**(2026-10-16 · 사람 결정 D3 · REQ-API-336). 유예 · 기각은 그 발견을 닫는
   * 처분을 남기고(리뷰 센터의 처분과 같은 자리 — `writeResolutionInTx`), 고칠 것은 발견을 열린 채로 둔다 — 넘긴 세션이 고친 뒤
   * 커밋과 함께 `fixed` 로 닫는다. 변경 요청으로 보낸 카드는 여기서 결정하지 않는다 — 그 CR 의 승인 · 거절이 결정이다.
   */
  private async decideEscalationInTx(
    tx: Parameters<Parameters<NervDb['transaction']>[0]>[0],
    emit: Parameters<Parameters<EventService['transact']>[0]>[1],
    input: {
      projectId: string;
      resolutionId: string;
      resolution: EscalationResolution;
      comment: string;
      userId: string;
      /** 세션에서 사람이 대답했으면 그 세션(REQ-API-362) */
      viaSessionId: string | null;
    },
  ): Promise<void> {
    const { rows } = await tx.execute<{
      finding_id: string;
      change_request_id: string | null;
      cr_key: string | null;
      finding_status: string;
    }>(sql`
      SELECT r.finding_id, r.change_request_id, cr.key AS cr_key, f.status::text AS finding_status
        FROM resolution r
        JOIN finding f ON f.id = r.finding_id
   LEFT JOIN change_request cr ON cr.id = r.change_request_id
       WHERE r.id = ${input.resolutionId}
    `);
    const escalated = rows[0];
    if (escalated === undefined) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.review.finding_not_found'), {
        kind: 'not_found',
      });
    }
    if (escalated.change_request_id !== null) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.escalation.decided_by_cr'), {
        kind: 'escalation_has_cr',
        change_request_key: escalated.cr_key,
      });
    }
    if (escalated.finding_status !== 'open') {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.review.already_resolved'), {
        kind: 'already_resolved',
        status: escalated.finding_status,
      });
    }
    if (input.resolution === 'fix') return;
    await writeResolutionInTx(tx, emit, {
      projectId: input.projectId,
      findingId: escalated.finding_id,
      userId: input.userId,
      sessionId: input.viaSessionId,
      isAgent: input.viaSessionId !== null,
      kind: input.resolution === 'wont_fix' ? 'deferred' : 'dismissed',
      status: input.resolution,
      rationale: input.comment,
    });
  }

  /**
   * EP-APR-06 — **일괄 결정**(2026-09-22 · REQ-API-162~164 · 사람 결정).
   *
   * **판정을 두 벌로 만들지 않는다**(D-05). 이 메서드가 하는 일은 자격을 한 번 묻고
   * `decide()` 를 건마다 그대로 부르는 것뿐이다 — 지시자≠승인자·정족수·역할 큐·stale
   * 차단은 전부 그 안에 있고, 여기서 다시 판정하면 언젠가 한쪽만 고쳐진다.
   *
   * 규율 넷:
   *   ① **건마다 제 트랜잭션.** 한 건의 실패가 나머지를 되돌리면 안 된다. 그래서 일괄의
   *      응답은 "성공/실패" 가 아니라 **항목별 결과**이고, 200 이 전부 성공을 뜻하지 않는다.
   *   ② **순차로 돈다.** 같은 대상의 슬롯이 섞여 들어오면 병렬은 `FOR UPDATE` 로 서로를
   *      기다린다. 상한(`BULK_DECISION_LIMIT`)이 그 시간을 잡는다.
   *   ③ **`seen_content_hash` 는 건마다 간다.** 일괄이 이 검사를 건너뛰면 일괄 승인은
   *      stale 승인 차단(OWASP ASI09 방어)의 구멍이 된다.
   *   ④ **승인·거절만이다.** 화면이 내는 조작이 그 둘이고, 일괄 `comment` 는 아무도
   *      요청하지 않은 셋째 경로다(그것도 카드를 대기에서 치운다).
   */
  async decideBulk(input: {
    actor: Actor;
    userId: string;
    decision: ApprovalDecision;
    comment?: string;
    items: { id: string; seenContentHash?: string | null }[];
  }): Promise<{
    ok: true;
    batch_id: string;
    decided: number;
    failed: number;
    results: BulkDecisionResult[];
  }> {
    // 어휘의 정본은 `approval_decision` 이고, 일괄은 **그중 둘**이다(위 규율 ④).
    const decision = assertVocab([input.decision], BULK_DECISIONS, 'decision')[0] as
      'approve' | 'reject';
    assertHuman(input.actor, 'inbox_decide', '/inbox');

    // **못 생긴 id 하나가 배치를 죽이지 않게.** uuid 가 아닌 값을 그대로 넘기면 Postgres 가
    // 22P02 로 질의 전체를 거절한다 — 그 한 건만 `not_found` 로 떨어뜨리고 나머지는 돈다.
    const isUuid = (v: string): boolean =>
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
    const ids = [...new Set(input.items.map((item) => item.id))].filter(isUuid);

    // 자격은 **목록과 같은 식**으로 한 번에 묻는다(`canBulkApproveSql`). 멤버십 조건도
    // `detail()` 과 같다 — 못 보는 프로젝트의 결재는 여기서도 없는 것이다.
    const eligible = new Map<string, { projectId: string; canBulk: boolean; reason: string }>();
    if (ids.length > 0) {
      const { rows } = await this.db.execute<{
        id: string;
        project_id: string;
        can_bulk_approve: boolean;
        bulk_block_reason: string | null;
      }>(sql`
        SELECT a.id, a.project_id,
               ${canBulkApproveSql(input.userId)},
               ${bulkBlockReasonSql(input.userId)}
          FROM approval a
     LEFT JOIN spec_version sv ON sv.id = a.subject_id AND a.subject_type = 'spec_version'
     LEFT JOIN agent_session owner ON owner.id = sv.author_session_id
         WHERE a.id IN (${sql.join(
           ids.map((id) => sql`${id}::uuid`),
           sql`, `,
         )})
           AND EXISTS (
             SELECT 1 FROM membership m
              JOIN project p ON p.id = a.project_id
              WHERE m.user_id = ${input.userId} AND m.org_id = p.org_id
                AND (m.project_id IS NULL OR m.project_id = p.id)
           )
      `);
      for (const row of rows)
        eligible.set(row.id, {
          projectId: row.project_id,
          canBulk: row.can_bulk_approve,
          reason: row.bulk_block_reason ?? 'bulk_not_eligible',
        });
    }

    const batchId = newId();
    const results: BulkDecisionResult[] = [];
    for (const item of input.items) {
      const row = eligible.get(item.id);
      if (row === undefined) {
        results.push({
          id: item.id,
          ok: false,
          code: NERV_ERROR.PRECONDITION,
          kind: 'not_found',
          descriptor: msg('error.approval.not_found'),
        });
        continue;
      }
      // **거절은 일괄 자격을 묻지 않는다.** 서버가 막는 것은 승인뿐이고(EP-APR-03),
      // 저위험 조건은 "본문을 안 읽고 통과시키는" 승인에만 뜻이 있다. 거절은 문서를
      // 되돌리는 쪽이라 같은 위험을 만들지 않는다.
      if (decision === 'approve' && !row.canBulk) {
        results.push({
          id: item.id,
          ok: false,
          code: NERV_ERROR.FORBIDDEN,
          kind: row.reason,
          descriptor: msg('error.approval.bulk_not_eligible'),
        });
        continue;
      }
      try {
        const decided = await this.decide({
          actor: input.actor,
          projectId: row.projectId,
          approvalId: item.id,
          userId: input.userId,
          decision,
          batchId,
          ...(input.comment === undefined ? {} : { comment: input.comment }),
          ...(item.seenContentHash == null ? {} : { seenContentHash: item.seenContentHash }),
        });
        results.push({
          id: item.id,
          ok: true,
          ...(decided.quorum === undefined ? {} : { quorum: decided.quorum }),
          ...(decided.change_request === undefined
            ? {}
            : { change_request: decided.change_request }),
        });
      } catch (error) {
        if (!(error instanceof NervError)) throw error;
        results.push({
          id: item.id,
          ok: false,
          code: error.code,
          kind: typeof error.details['kind'] === 'string' ? error.details['kind'] : null,
          descriptor: error.descriptor,
        });
      }
    }

    const decided = results.filter((r) => r.ok).length;
    // **일괄이 일어났다는 사실 자체를 남긴다.** 건별 이벤트에도 `batch_id` 가 붙지만,
    // 전부 실패한 배치는 건별 이벤트가 하나도 없어 감사에서 사라진다 — 반사적 승인을
    // 세려면 "몇 건을 한 번에 눌렀나" 가 성공 여부와 별개로 남아야 한다.
    this.logger.log(
      `일괄 결정 ${batchId} — ${decision} ${decided}/${results.length} (user ${input.userId})`,
    );
    return {
      ok: true,
      batch_id: batchId,
      decided,
      failed: results.length - decided,
      results,
    };
  }

  /**
   * EP-SPEC-27 · `nerv_spec_approve` — **바로 승인**(2026-10-11 사람 결정 · REQ-API-287 · 291).
   *
   * admin · planner 가 초안을 **검토 요청과 내 승인 한 번으로** 확정한다. 새 판정을 만들지 않는다 — 제출
   * (`SpecService.submitInTx` — 사전 검토 · 등급 · 슬롯)과 결정(`decideInTx` — 자격 · 지시자≠승인자 · 한
   * 사람 한 번 · 정족수)을 **한 트랜잭션에** 차례로 부를 뿐이다. 둘로 나누면 그 사이의 실패가 아무도
   * 승인하지 않은 검토 중 문서를 남긴다.
   *
   * - 등급은 그대로다: T0 · T1 은 바로 승인되고(승인자는 누른 사람), T2 는 내 승인으로 확정되며, T3 은
   *   내 승인이 한 자리를 채우고 **다른 사람 한 명**을 기다린다(정족수는 서로 다른 2인).
   * - 이미 검토 중인 버전이면 제출을 건너뛰고 내가 누를 수 있는 자리를 결정한다 — 세션이 먼저 검토
   *   요청을 올린 뒤 사람이 그 자리에서 승인을 말한 경우다.
   * - **본 지문이 필수다.** 초안은 가변이라 에이전트가 그 사이 고쳐 쓸 수 있다. 다르면 아무것도 바꾸지
   *   않고 409 `stale_approval` 과 다시 읽을 호출을 준다.
   * - **토큰은 MCP 도구로만 온다**(A3 — 클라이언트가 호출마다 사람에게 묻는다). REST 는 사람만이다:
   *   스킬이 허용한 `curl` 로 같은 일을 하면 그 승인 창을 건너뛴다.
   */
  async approveDirect(input: {
    actor: Actor;
    /** 어느 표면에서 왔나 — 판정은 여기 있고 표면은 그 사실만 전한다(D-05) */
    surface: 'rest' | 'mcp';
    projectId: string;
    specVersionId: string;
    userId: string;
    seenContentHash: string;
    /** 도구 호출의 세션 — MCP 에서만 있다 */
    sessionId?: string | null;
    /** 일괄의 한 건인가(EP-SPEC-28) */
    batchId?: string;
    /** 초안이 변경 요청이면 승인과 함께 할 일(2026-10-16 · REQ-API-331) */
    crActions?: CrActions | null;
  }): Promise<DirectApproveResult> {
    const viaSessionId = input.surface === 'mcp' ? (input.sessionId ?? null) : null;
    // 도구로 온 승인은 **세션을 거쳤다는 사실**이 남아야 한다 — 없으면 감사가 사람이 화면에서 누른 것으로 읽는다
    if (input.surface === 'mcp' && viaSessionId === null) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.mcp.no_session'), {
        kind: 'session_required',
      });
    }
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      input.specVersionId,
    );
    if (input.surface === 'rest' && input.actor.isAgent) {
      // 막기만 하지 않는다 — 사람이 누를 곳(그 문서)을 함께 준다
      assertHuman(
        input.actor,
        'approve',
        isUuid
          ? await this.specs.versionWebUrl(this.db, input.projectId, input.specVersionId)
          : undefined,
      );
    }
    const roles = await this.auth.assertMembership(input.userId, input.projectId);
    if (!canDirectApprove(roles)) {
      throw new NervError(NERV_ERROR.FORBIDDEN, msg('error.approval.direct_role'), {
        kind: 'missing_role',
        required: ['spec:approve', 'approval:decide'],
        roles,
      });
    }
    if (!isUuid) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.draft_not_found'), {
        kind: 'not_found',
      });
    }

    return this.events.transact(async (tx, emit) => {
      const { rows } = await tx.execute<{
        status: string;
        content_hash: string;
        spec_key: string;
        version_no: number;
      }>(sql`
        SELECT sv.status::text AS status, encode(sv.content_hash, 'hex') AS content_hash,
               s.key AS spec_key, sv.version_no
          FROM spec_version sv JOIN spec s ON s.id = sv.spec_id
         WHERE sv.id = ${input.specVersionId} AND s.project_id = ${input.projectId}
         FOR UPDATE OF sv
      `);
      const version = rows[0];
      if (version === undefined) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.spec.draft_not_found'), {
          kind: 'not_found',
        });
      }
      const versionNo = Number(version.version_no);
      // **사람이 본 것과 승인되는 것이 같아야 한다** — 제출보다 먼저 본다(바뀐 초안을 동결하지 않는다)
      if (version.content_hash !== input.seenContentHash.toLowerCase()) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.approval.content_changed'), {
          kind: 'stale_approval',
          seen: input.seenContentHash,
          current: version.content_hash,
          version_no: versionNo,
          // 다시 읽을 곳 — 그 버전 그대로(REQ-API-199 와 같은 규율)
          reread: {
            tool: 'nerv_spec_get',
            args: { spec_id: version.spec_key, version: versionNo },
          },
        });
      }

      // 고른 제안을 먼저 남긴다 — 자동 통과(T0 · T1)면 아래 제출이 곧 승인이라 그 자리에서 쓰인다(REQ-API-331)
      if (input.crActions != null) {
        await planChangeRequestInTx(tx, input.specVersionId, input.crActions);
      }
      if (version.status === 'draft') {
        const submitted = await this.specs.submitInTx(tx, emit, {
          projectId: input.projectId,
          specVersionId: input.specVersionId,
          userId: input.userId,
          sessionId: viaSessionId,
          roles,
          direct: { approverUserId: input.userId },
        });
        if (submitted.status === 'approved') {
          const changeRequest = await changeRequestOutcomeOfVersion(
            tx,
            input.projectId,
            input.specVersionId,
          );
          return {
            status: 'approved',
            spec_key: version.spec_key,
            version_id: input.specVersionId,
            version_no: versionNo,
            gate_tier: submitted.gate.tier,
            auto_passed: true,
            approval_id: null,
            web_url: await this.specs.versionWebUrl(tx, input.projectId, input.specVersionId),
            ...(changeRequest === null ? {} : { change_request: changeRequest }),
          };
        }
      } else if (version.status !== 'in_review') {
        throw new NervError(
          NERV_ERROR.PRECONDITION,
          msg('error.spec.not_draft', { status: version.status }),
          { kind: 'not_draft', status: version.status, version_no: versionNo },
        );
      }

      // **내가 누를 자리를 고른다** — 판정 식은 받은 요청과 한 벌이다(`canApproveSql`). 누를 자리가 없으면
      // 맨 앞 자리로 `decideInTx` 를 불러 **그 판정의 거절**을 그대로 돌려준다(이유를 두 벌로 적지 않는다)
      const { rows: slots } = await tx.execute<{ id: string; approvals_required: number }>(sql`
        SELECT a.id, ${approvalsRequiredExpr()} AS approvals_required
          FROM approval a
          JOIN spec_version sv ON sv.id = a.subject_id
     LEFT JOIN agent_session owner ON owner.id = sv.author_session_id
         WHERE a.subject_type = 'spec_version' AND a.subject_id = ${input.specVersionId}
           AND a.project_id = ${input.projectId} AND a.decision IS NULL
         ORDER BY ${canApproveExpr(input.userId)} DESC, a.assignee_role NULLS FIRST,
                  a.requested_at, a.id
      `);
      const slot = slots[0];
      if (slot === undefined) {
        throw new NervError(NERV_ERROR.PRECONDITION, msg('error.approval.not_found'), {
          kind: 'not_found',
        });
      }
      // **일괄은 정족수 2 이상(T3)을 건너뛴다** — 받은 요청의 일괄과 같은 규칙이고 admin 은 면제다
      // (REQ-API-163 · 289). 던지면 이 건의 트랜잭션이 되돌려져 초안은 초안으로 남는다
      if (input.batchId !== undefined && !roles.includes('admin') && slot.approvals_required > 1) {
        throw new NervError(NERV_ERROR.FORBIDDEN, msg('error.approval.bulk_not_eligible'), {
          kind: 'bulk_quorum',
        });
      }
      const decided = await this.decideInTx(tx, emit, {
        projectId: input.projectId,
        approvalId: slot.id,
        userId: input.userId,
        decision: 'approve',
        seenContentHash: input.seenContentHash.toLowerCase(),
        direct: true,
        viaSessionId,
        ...(input.batchId === undefined ? {} : { batchId: input.batchId }),
      });
      const { rows: gate } = await tx.execute<{ tier: string | null }>(sql`
        SELECT e.payload->>'gate_tier' AS tier FROM event e
         WHERE e.type = ${NERV_EVENT.SPEC_SUBMITTED} AND e.subject_id = ${input.specVersionId}
         ORDER BY e.occurred_at DESC LIMIT 1
      `);
      const satisfied = decided.quorum?.satisfied ?? true;
      const { rows: waiting } = satisfied
        ? { rows: [] as { id: string }[] }
        : await tx.execute<{ id: string }>(sql`
            SELECT id FROM approval
             WHERE subject_type = 'spec_version' AND subject_id = ${input.specVersionId}
               AND decision IS NULL
             ORDER BY assignee_role NULLS FIRST, requested_at, id
             LIMIT 1
          `);
      const waitingId = waiting[0]?.id ?? null;
      return {
        status: satisfied ? 'approved' : 'in_review',
        spec_key: version.spec_key,
        version_id: input.specVersionId,
        version_no: versionNo,
        gate_tier: gate[0]?.tier ?? null,
        auto_passed: false,
        approval_id: waitingId,
        ...(decided.quorum === undefined ? {} : { quorum: decided.quorum }),
        ...(decided.self_approved === true ? { self_approved: true as const } : {}),
        ...(decided.change_request === undefined ? {} : { change_request: decided.change_request }),
        // 확정됐으면 그 문서, 아직이면 **남은 자리의 카드**다 — 거기서 다른 사람이 결정한다
        web_url:
          waitingId === null
            ? await this.specs.versionWebUrl(tx, input.projectId, input.specVersionId)
            : this.specs.inboxUrl(waitingId),
      };
    });
  }

  /**
   * EP-SPEC-28 — **일괄 바로 승인**(2026-10-11 사람 결정 · REQ-API-289). 받은 요청의 일괄(EP-APR-06)과 같은
   * 규율이다: 건마다 제 트랜잭션 · 순차 · 지문은 건마다 · 항목별 결과. 판정은 `approveDirect` 그대로다 —
   * 일괄이 더하는 것은 **정족수 2 이상(T3)을 건너뛰는 것**뿐이다(admin 은 면제).
   */
  async approveDirectBulk(input: {
    actor: Actor;
    projectId: string;
    userId: string;
    items: { versionId: string; seenContentHash: string }[];
  }): Promise<{
    ok: true;
    batch_id: string;
    approved: number;
    waiting: number;
    failed: number;
    results: DirectBulkResult[];
  }> {
    assertHuman(input.actor, 'approve');
    const batchId = newId();
    const results: DirectBulkResult[] = [];
    for (const item of input.items) {
      try {
        const done = await this.approveDirect({
          actor: input.actor,
          surface: 'rest',
          projectId: input.projectId,
          specVersionId: item.versionId,
          userId: input.userId,
          seenContentHash: item.seenContentHash,
          batchId,
        });
        results.push({
          version_id: item.versionId,
          ok: true,
          status: done.status,
          spec_key: done.spec_key,
          ...(done.quorum === undefined ? {} : { quorum: done.quorum }),
          ...(done.change_request === undefined ? {} : { change_request: done.change_request }),
        });
      } catch (error) {
        if (!(error instanceof NervError)) throw error;
        // 역할이 없으면 건마다 같은 답이다 — 배치 전체의 거절로 올린다(목록을 50번 같은 문장으로 채우지 않는다)
        if (error.details['kind'] === 'missing_role') throw error;
        results.push({
          version_id: item.versionId,
          ok: false,
          code: error.code,
          kind: typeof error.details['kind'] === 'string' ? error.details['kind'] : null,
          descriptor: error.descriptor,
        });
      }
    }
    const approved = results.filter((r) => r.ok && r.status === 'approved').length;
    const waiting = results.filter((r) => r.ok && r.status === 'in_review').length;
    // 일괄이 일어났다는 사실 자체를 남긴다 — 전부 실패한 배치는 건별 이벤트가 없다(decideBulk 와 같다)
    this.logger.log(
      `일괄 바로 승인 ${batchId} — ${String(approved + waiting)}/${String(results.length)} (user ${input.userId})`,
    );
    return {
      ok: true,
      batch_id: batchId,
      approved,
      waiting,
      failed: results.length - approved - waiting,
      results,
    };
  }

  /**
   * EP-SPEC-29 — **내가 바로 승인할 수 있는 초안**(2026-10-11 사람 결정 · REQ-API-290). 스펙 목록의 "초안
   * 승인" 칩이 켜질 때만 부른다. EP-SPEC-26 과 같은 이유로 트리 노드에 얹지 않는다 — 사람마다 다른 값이
   * 트리 응답에 섞이면 모든 트리 요청이 무거워진다.
   *
   * 항목마다 **본 지문**(`content_hash`)을 준다 — 일괄이 그 값을 그대로 돌려보내야 그 사이에 바뀐 초안이
   * 막힌다. 바로 승인할 수 없는 역할이면 빈 목록이다(받은 요청처럼 "내가 할 일" 의 목록이다).
   * 등급은 검토 요청 때 정해지므로 여기서 미리 셈하지 않는다 — 일괄에서 빠지는 T3 은 결과가 말한다.
   */
  async approvableDrafts(input: {
    actor: Actor;
    userId: string;
    projectId: string;
  }): Promise<{ items: Record<string, unknown>[] }> {
    assertHuman(input.actor, 'approve');
    const roles = await this.auth.assertMembership(input.userId, input.projectId);
    if (!canDirectApprove(roles)) return { items: [] };
    const { rows } = await this.db.execute<{
      version_id: string;
      version_no: number;
      spec_key: string;
      spec_title: string;
      spec_type: string;
      content_hash: string;
      updated_at: string;
      author_name: string | null;
      by_agent: boolean;
      approved_version_no: number | null;
      body_md: string;
      base_body: string | null;
      base_version_no: number | null;
      acknowledged: boolean;
    }>(sql`
      SELECT sv.id AS version_id, sv.version_no, s.key AS spec_key, s.title AS spec_title,
             s.type::text AS spec_type, encode(sv.content_hash, 'hex') AS content_hash,
             sv.updated_at::text AS updated_at, u.display_name AS author_name,
             (sv.author_session_id IS NOT NULL) AS by_agent,
             (SELECT max(o.version_no) FROM spec_version o
               WHERE o.spec_id = s.id AND o.status = 'approved')::int AS approved_version_no,
             sv.body_md, base.body_md AS base_body, base.version_no AS base_version_no,
             (sv.shrink_ack_at IS NOT NULL) AS acknowledged
        FROM spec_version sv
        JOIN spec s ON s.id = sv.spec_id
        JOIN project p ON p.id = s.project_id
   LEFT JOIN "user" u ON u.id = sv.author_user_id
   LEFT JOIN spec_version base ON base.id = sv.base_version_id
       WHERE s.project_id = ${input.projectId} AND sv.status = 'draft'
         AND s.archived_at IS NULL AND p.archived_at IS NULL
       ORDER BY s.key
    `);
    return {
      items: rows.map(({ body_md, base_body, base_version_no, acknowledged, ...row }) => ({
        ...row,
        // 확인 목록이 크게 줄어든 초안을 따로 표시한다(REQ-WEB-298) — 사전 검토와 같은 함수다
        body_change:
          base_body === null
            ? null
            : {
                ...bodyChange(base_body, body_md),
                base_version_no: Number(base_version_no),
                acknowledged,
              },
        can_approve: true,
        can_approve_reason: null,
        can_bulk_approve: true,
        bulk_block_reason: null,
      })),
    };
  }

  /**
   * **하트비트 역채널에 실을 결재 결정**(2026-09-07 · REQ-API-133).
   *
   * 질문 답변과 같은 창(1시간)·같은 상한(10건)이고, 같은 규율이다: **전달로 소멸하지
   * 않는다.** 하트비트는 유실될 수 있는 호출이라 한 번 실어 보내고 지우면 그 결정은
   * 아무도 모르는 결정이 된다 — 창이 닫힐 때까지 매번 다시 싣고, 중복 처리는 에이전트가
   * 멱등으로 감당한다(`question_answered` 가 이미 그 규약이다).
   *
   * 이 채널이 없던 동안 `NERV_APPROVAL_REQUIRED` 는 "하트비트로 확인하라" 는 다음 행동을
   * 주면서 정작 하트비트에 그 결과를 싣지 않았다 — 있는 것처럼 말하는 채널이 없는 채널보다
   * 나쁘다.
   */
  async pendingDecisionsFor(sessionId: string): Promise<Record<string, unknown>[]> {
    const { rows } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT 'approval_decided' AS kind, a.id AS approval_id,
             a.subject_type::text AS subject_type, a.subject_id,
             a.decision::text AS decision, a.comment_md,
             a.decided_at::text AS decided_at, u.display_name AS decided_by,
             COALESCE(s.key, t.key, f.title, ef.title) AS subject_key,
             -- **에스컬레이션 카드의 결정**(2026-10-16 · 사람 결정 D3 · REQ-API-336) — 어느 발견을 무엇으로 정했는가. 결재 행의
             -- 결정 값(승인 · 거절)만으로는 고칠 것 · 유예 · 기각 · 변경 요청이 갈리지 않는다 — 결정 이벤트가 그것을 든다
             er.finding_id AS finding_id,
             (SELECT de.payload->>'resolution' FROM event de
               WHERE a.subject_type = 'escalation' AND de.type = ${NERV_EVENT.APPROVAL_DECIDED}
                 AND de.subject_id = a.id
               ORDER BY de.occurred_at DESC LIMIT 1) AS resolution,
             (SELECT de.payload->>'change_request_key' FROM event de
               WHERE a.subject_type = 'escalation' AND de.type = ${NERV_EVENT.APPROVAL_DECIDED}
                 AND de.subject_id = a.id
               ORDER BY de.occurred_at DESC LIMIT 1) AS change_request_key
        FROM approval a
   -- 결정자는 **누른 사람**이다(2026-09-26) — 지정자로 읽던 동안 admin 이 대신 결정한 카드는 에이전트에게
   -- 지정자의 이름으로 갔다
   LEFT JOIN "user" u ON u.id = COALESCE(a.decided_by_user_id, a.assignee_user_id)
   LEFT JOIN spec_version sv ON sv.id = a.subject_id AND a.subject_type = 'spec_version'
   LEFT JOIN spec s ON s.id = sv.spec_id
   LEFT JOIN task t ON t.id = a.subject_id AND a.subject_type = 'plan'
   LEFT JOIN finding f ON f.id = a.subject_id AND a.subject_type = 'finding'
   LEFT JOIN resolution er ON er.id = a.subject_id AND a.subject_type = 'escalation'
   LEFT JOIN finding ef ON ef.id = er.finding_id
       WHERE a.requested_by_session_id = ${sessionId}
         AND a.decision IS NOT NULL
         AND a.decided_at > now() - interval '1 hour'
       ORDER BY a.decided_at DESC LIMIT 10
    `);
    /**
     * **만료도 결정처럼 돌려준다**(2026-10-15 · 사람 결정 · REQ-API-306). 만료는 결재 행에 결정을 쓰지 않으므로 위 질의에
     * 걸리지 않는다 — 그러면 스펙 검토를 올리고 기다리던 세션은 7일 뒤 그 버전이 초안으로 돌아간 사실을 영영 듣지
     * 못한다. 만료 이벤트가 그 라운드의 요청 세션을 든다(결재 행의 요청 세션은 다시 제출하면 바뀐다). 창과 상한은
     * 결정과 같다 — 1시간 · 10건 · 전달로 소멸하지 않는다.
     */
    const { rows: expired } = await this.db.execute<Record<string, unknown>>(sql`
      SELECT 'approval_expired' AS kind, e.payload->>'approval_id' AS approval_id,
             'spec_version' AS subject_type, e.subject_id,
             e.occurred_at::text AS expired_at, s.key AS subject_key, sv.version_no
        FROM agent_session se
        JOIN event e ON e.project_id = se.project_id
   LEFT JOIN spec_version sv ON sv.id = e.subject_id
   LEFT JOIN spec s ON s.id = sv.spec_id
       WHERE se.id = ${sessionId}
         AND e.type = ${NERV_EVENT.APPROVAL_EXPIRED}
         AND e.occurred_at > now() - interval '1 hour'
         AND e.payload->>'requested_by_session_id' = ${sessionId}::text
       ORDER BY e.occurred_at DESC LIMIT 10
    `);
    return [...rows, ...expired];
  }

  /**
   * EP-APR-04 게이트 면제 — **면제도 결재 레코드다**(FR-10).
   * 사유가 없으면 CHECK 가 막는다(4.3 §2.8). 기록되지 않는 면제는 면제가 아니라 구멍이다.
   *
   * **사람 전용이고 판정은 여기다**(REQ-API-123). 역할 문턱(`@RequireRole`)만으로는 막히지
   * 않는다 — PAT 도 소유자의 멤버십 역할로 그 문턱을 지난다(`project-access.guard.ts`).
   * 게이트가 사유 검사보다 앞이라 에이전트 호출은 DB 를 한 번도 건드리지 않는다.
   */
  async bypass(input: {
    projectId: string;
    subjectType: 'spec_version' | 'change_request' | 'plan' | 'question' | 'gate_bypass';
    subjectId: string;
    userId: string;
    reason: string;
    actor: Actor;
    /**
     * **면제할 리뷰 종류**(2026-10-09 · REQ-API-274). 주면 `subjectId` 는 이 프로젝트의 작업(키 또는 UUID)이고,
     * 그 작업의 done 게이트가 이 종류만 요구에서 뺀다. 주지 않으면 범위 없는 면제다 — admin 이 아니면 역할이 면제할 수
     * 있는 종류 전부로 풀어 읽는다(2026-10-11 · REQ-API-293).
     */
    kinds?: readonly string[] | undefined;
    /** 면제한 사람의 이 프로젝트 역할 — 종류마다 면제할 수 있는 역할이 다르다(spec-workflow §1.6) */
    roles?: readonly string[] | undefined;
    /**
     * **브랜치 면제**(2026-10-16 · 사람 결정 D4 · REQ-API-339). 주면 대상은 작업이 아니라 이 브랜치다 — `subjectId` 는 보지 않고
     * 결재 행의 `subject_id` 에 프로젝트 id 를 둔다. 리뷰가 없는 브랜치에도 낸다. 종류 · 역할 규칙(REQ-API-274 · 293)은 같다
     */
    branch?: string | undefined;
    /** 브랜치 면제를 커밋 하나로 좁힌다(40자 · 소문자 — 표면이 맞춰 온다). 없으면 그 브랜치의 모든 커밋이다 */
    headSha?: string | undefined;
  }): Promise<{
    approval_id: string;
    task_key?: string;
    kinds?: string[];
    expanded?: true;
    branch?: string;
    head_sha?: string | null;
  }> {
    assertHuman(input.actor, 'bypass');
    if (input.reason.trim() === '') {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.approval.waiver_reason_required'), {
        kind: 'bypass_reason_required',
      });
    }
    const roles = input.roles ?? [];
    // **범위 없는 면제는 admin 만 낸다**(2026-10-11 · REQ-API-293 · 사람 결정). planner · developer 가 종류를 고르지
    // 않으면 그 역할이 면제할 수 있는 종류 전부로 풀어 읽는다 — 범위 없는 면제가 권한표(spec-workflow §1.6)의
    // "스펙 계열만 · 코드 계열만" 을 넘지 않게 한다. 기록(`bypass_kinds` · 이벤트)에는 풀어 읽은 종류가 남는다
    const expanded = input.kinds === undefined && !canBypassUnscoped(roles);
    // 어휘의 정본은 `review_kind` 다 — 모르는 종류는 거절이지 무시가 아니다(REQ-API-112)
    const kinds =
      input.kinds !== undefined
        ? [...new Set(assertVocab([...input.kinds], reviewKind.enumValues, 'kinds'))]
        : expanded
          ? waivableReviewKinds(roles)
          : null;
    if (kinds !== null && kinds.length === 0) {
      // 면제할 수 있는 종류가 하나도 없는 역할이다 — 범위 없는 면제는 admin 의 것이라 넘길 것이 없다
      throw new NervError(NERV_ERROR.FORBIDDEN, msg('error.approval.bypass_unscoped_forbidden'), {
        kind: 'bypass_unscoped_forbidden',
        roles,
      });
    }
    if (input.branch !== undefined)
      return this.bypassBranch({ ...input, branch: input.branch }, kinds, expanded);
    return this.events.transact(async (tx, emit) => {
      let subjectId = input.subjectId;
      let taskKey: string | null = null;
      if (kinds !== null) {
        // **범위를 고른 면제는 작업에 붙는다** — done 게이트가 작업 id 로 면제를 찾는다
        const ref = entityRef(input.subjectId);
        const { rows: tasks } = await tx.execute<{
          id: string;
          key: string;
          archived: boolean;
        }>(sql`
          SELECT id, key, archived_at IS NOT NULL AS archived FROM task
           WHERE project_id = ${input.projectId}
             AND ${ref.id === null ? sql`key = ${ref.key ?? ''}` : sql`id = ${ref.id}`}
        `);
        const task = tasks[0];
        if (task === undefined) {
          throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.not_found'), {
            kind: 'not_found',
            task: input.subjectId,
          });
        }
        // 보관한 작업은 done 으로 가지 않는다 — 그 작업의 리뷰 면제는 쓸 데가 없다(REQ-API-286)
        if (task.archived) {
          throw new NervError(NERV_ERROR.PRECONDITION, msg('error.task.archived'), {
            kind: 'task_archived',
            task: task.key,
          });
        }
        subjectId = task.id;
        taskKey = task.key;
        // **역할마다 면제할 수 있는 종류가 다르다**(spec-workflow §1.6 권한표) — 코드 계열은 developer · admin,
        // 스펙 계열은 planner · admin. 하나라도 못 하면 아무것도 기록하지 않는다
        const forbidden = kinds.filter((kind) => !canWaiveReviewKind(roles, kind));
        if (forbidden.length > 0) {
          throw new NervError(
            NERV_ERROR.FORBIDDEN,
            msg('error.approval.bypass_kind_forbidden', { kinds: forbidden.join(' · ') }),
            { kind: 'bypass_kind_forbidden', kinds: forbidden, roles },
          );
        }
        // **코드를 낸 작업의 코드 리뷰는 면제하지 않는다** — 면제의 전제는 "코드 산출물이 없다" 이다
        const codeKinds = kinds.filter((kind) =>
          (CODE_REVIEW_KINDS as readonly string[]).includes(kind),
        );
        if (codeKinds.length > 0) {
          const { rows: code } = await tx.execute<{ kind: string; locator: string }>(sql`
            SELECT kind::text AS kind, locator FROM evidence
             WHERE task_id = ${task.id}
               AND kind::text = ANY(${sqlArray(CODE_EVIDENCE_KINDS, 'text')})
             ORDER BY created_at LIMIT 5
          `);
          if (code.length > 0) {
            throw new NervError(
              NERV_ERROR.PRECONDITION,
              msg('error.approval.bypass_has_code', { kinds: codeKinds.join(' · ') }),
              { kind: 'bypass_has_code', kinds: codeKinds, evidence: code },
            );
          }
        }
      }
      const approvalId = newId();
      await tx.execute(sql`
        INSERT INTO approval (id, project_id, subject_type, subject_id, requested_by_user_id,
                              decision, decided_at, decided_by_user_id, is_bypass, bypass_reason,
                              bypass_kinds)
        VALUES (${approvalId}, ${input.projectId}, ${input.subjectType}::approval_subject_type,
                -- 면제는 **낸 사람이 곧 결정한 사람**이다 — 묻지 않고 지나가는 것이 면제다
                ${subjectId}, ${input.userId}, 'approve', now(), ${input.userId},
                true, ${input.reason},
                ${kinds === null ? null : sqlArray(kinds, 'review_kind')})
      `);
      await emit({
        type: NERV_EVENT.GATE_BYPASSED,
        projectId: input.projectId,
        subjectType: 'approval',
        subjectId: approvalId,
        ...(taskKey === null ? {} : { subjectKey: taskKey }),
        actorUserId: input.userId,
        isAgent: input.actor.isAgent,
        payload: {
          reason: input.reason,
          ...(kinds === null ? {} : { kinds, task_id: subjectId, task_key: taskKey }),
          // 종류를 고르지 않았는데 역할로 풀어 읽은 면제 — 감사가 "범위 없이 냈다" 는 사실을 잃지 않게 한다
          ...(expanded ? { expanded: true } : {}),
        },
      });
      return kinds === null
        ? { approval_id: approvalId }
        : {
            approval_id: approvalId,
            task_key: taskKey ?? '',
            kinds,
            ...(expanded ? { expanded: true as const } : {}),
          };
    });
  }

  /**
   * **브랜치 면제**(2026-10-16 · 사람 결정 D4 · REQ-API-339). 작업 면제와 같은 결재 레코드이고 종류 · 역할 규칙도 같다 — 범위를
   * 고르지 않은 admin 은 리뷰 커버리지 전부, planner · developer 는 그 역할이 면제할 수 있는 종류 전부로 풀어 읽는다(앞에서
   * `kinds` · `expanded` 로 정해 온다). 다른 점은 둘이다.
   *
   * - **대상이 브랜치 문자열이다.** `subject_id` 는 uuid 라 브랜치를 가리킬 수 없어 프로젝트 id 를 두고 `branch` 열이 대상을
   *   든다(다형 참조 규칙의 예외 — database.md §2.8). 그래서 작업 면제의 done 게이트 조회(`subject_id = 작업 id`)에 걸리지 않는다.
   * - **코드 증적 검사가 없다.** 그 검사의 전제는 "그 작업이 코드를 내지 않았다" 인데 브랜치에는 작업이 없다. 브랜치 면제가
   *   넘기는 것은 게이트 판정(EP-REV-08)의 `uncovered` 하나뿐이다 — 리뷰가 있는 종류의 판정은 그대로다(REQ-API-340).
   *
   * 리뷰가 있는지 없는지는 보지 않는다 — 면제를 낸 뒤에 리뷰가 들어오면 그 라운드의 판정이 이긴다.
   */
  private async bypassBranch(
    input: {
      projectId: string;
      userId: string;
      reason: string;
      actor: Actor;
      roles?: readonly string[] | undefined;
      branch: string;
      headSha?: string | undefined;
    },
    kinds: string[] | null,
    expanded: boolean,
  ): Promise<{
    approval_id: string;
    branch: string;
    head_sha: string | null;
    kinds?: string[];
    expanded?: true;
  }> {
    const branch = input.branch.trim();
    const headSha = input.headSha === undefined ? null : input.headSha.trim().toLowerCase();
    if (branch === '') {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.approval.bypass_target_required'), {
        kind: 'invalid_input',
        field: 'branch',
      });
    }
    if (headSha !== null && !new RegExp(FULL_COMMIT_SHA_PATTERN).test(headSha)) {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.approval.bypass_head_not_full_sha'), {
        kind: 'invalid_input',
        field: 'head_sha',
      });
    }
    // 역할마다 면제할 수 있는 종류가 다르다 — 작업 면제와 같은 판정이다. 하나라도 못 하면 아무것도 기록하지 않는다
    const roles = input.roles ?? [];
    if (kinds !== null) {
      const forbidden = kinds.filter((kind) => !canWaiveReviewKind(roles, kind));
      if (forbidden.length > 0) {
        throw new NervError(
          NERV_ERROR.FORBIDDEN,
          msg('error.approval.bypass_kind_forbidden', { kinds: forbidden.join(' · ') }),
          { kind: 'bypass_kind_forbidden', kinds: forbidden, roles },
        );
      }
    }
    return this.events.transact(async (tx, emit) => {
      const approvalId = newId();
      await tx.execute(sql`
        INSERT INTO approval (id, project_id, subject_type, subject_id, requested_by_user_id,
                              decision, decided_at, decided_by_user_id, is_bypass, bypass_reason,
                              bypass_kinds, branch, head_sha)
        VALUES (${approvalId}, ${input.projectId}, 'gate_bypass'::approval_subject_type,
                -- 브랜치는 개체가 아니다 — 대상 칸에는 프로젝트를 두고 브랜치는 제 열에 둔다(REQ-DB-050)
                ${input.projectId}, ${input.userId}, 'approve', now(), ${input.userId},
                true, ${input.reason},
                ${kinds === null ? null : sqlArray(kinds, 'review_kind')},
                ${branch}, ${headSha})
      `);
      await emit({
        type: NERV_EVENT.GATE_BYPASSED,
        projectId: input.projectId,
        subjectType: 'approval',
        subjectId: approvalId,
        actorUserId: input.userId,
        isAgent: input.actor.isAgent,
        payload: {
          reason: input.reason,
          branch,
          head_sha: headSha,
          ...(kinds === null ? {} : { kinds }),
          ...(expanded ? { expanded: true } : {}),
        },
      });
      return {
        approval_id: approvalId,
        branch,
        head_sha: headSha,
        ...(kinds === null ? {} : { kinds }),
        ...(expanded ? { expanded: true as const } : {}),
      };
    });
  }

  /**
   * EP-APR-09 — **면제 끝내기**(2026-10-17 · 사람 결정 · 권장안 A · REQ-API-357).
   *
   * 결정은 거두지 않는다(2026-09-26 사람 결정) — 면제를 바로잡는 것은 새 결정이다. 그런데 그 새 결정이 없어서, 커밋을 적지 않은
   * 브랜치 면제는 그 브랜치의 모든 커밋에 계속 유효했다. 토큰 폐기와 같은 모양으로 둔다: 결재 행을 지우거나 되감지 않고 끝낸
   * 사람 · 시각 · 사유를 남기며, **그 뒤의 판정**(게이트 판정 · done 게이트)이 이 면제를 세지 않는다. 이미 지나간 통과(이미 done 이 된
   * 작업 · 이미 머지된 PR)는 그대로다 — 되감는 것이 아니라 앞으로의 효력을 끝내는 것이다.
   *
   * 끝낼 수 있는 사람은 **그 면제를 낸 사람 또는 admin** 이다. 면제를 낼 수 있는 역할(`@RequireRole`)은 컨트롤러가 본다. 이미 끝낸
   * 면제면 처음 끝낸 기록을 덮지 않고 `unchanged: true` 로 답한다(이벤트도 내지 않는다).
   */
  async revokeBypass(input: {
    projectId: string;
    approvalId: string;
    userId: string;
    reason: string;
    actor: Actor;
    roles?: readonly string[] | undefined;
  }): Promise<{
    approval_id: string;
    revoked_at: string;
    revoked_by_user_id: string;
    revoke_reason: string;
    task_key: string | null;
    branch: string | null;
    head_sha: string | null;
    kinds: string[] | null;
    unchanged?: true;
  }> {
    assertHuman(input.actor, 'bypass');
    const reason = input.reason.trim();
    if (reason === '') {
      throw new NervError(NERV_ERROR.PRECONDITION, msg('error.approval.revoke_reason_required'), {
        kind: 'revoke_reason_required',
      });
    }
    const id = entityRef(input.approvalId).id;
    const notFound = (): NervError =>
      new NervError(NERV_ERROR.PRECONDITION, msg('error.approval.bypass_not_found'), {
        kind: 'not_found',
        approval_id: input.approvalId,
      });
    if (id === null) throw notFound();
    return this.events.transact(async (tx, emit) => {
      const { rows } = await tx.execute<{
        id: string;
        by_user_id: string;
        subject_id: string;
        branch: string | null;
        head_sha: string | null;
        kinds: string[] | null;
        revoked_at: unknown;
        revoked_by_user_id: string | null;
        revoke_reason: string | null;
        task_key: string | null;
      }>(sql`
        SELECT a.id, a.decided_by_user_id AS by_user_id, a.subject_id, a.branch, a.head_sha,
               a.bypass_kinds::text[] AS kinds, a.revoked_at, a.revoked_by_user_id, a.revoke_reason,
               t.key AS task_key
          FROM approval a
     LEFT JOIN task t ON t.id = a.subject_id AND a.branch IS NULL
         WHERE a.project_id = ${input.projectId} AND a.id = ${id} AND a.is_bypass
           FOR UPDATE OF a
      `);
      const row = rows[0];
      if (row === undefined) throw notFound();
      // **낸 사람 또는 admin** — 남의 면제를 끝내는 것은 그 사람의 판단을 뒤집는 일이라 admin 의 몫이다
      if (
        !canRevokeWaiver({
          roles: input.roles ?? [],
          userId: input.userId,
          byUserId: row.by_user_id,
        })
      ) {
        throw new NervError(NERV_ERROR.FORBIDDEN, msg('error.approval.revoke_forbidden'), {
          kind: 'revoke_forbidden',
          approval_id: row.id,
        });
      }
      const scope = {
        task_key: row.task_key,
        branch: row.branch,
        head_sha: row.head_sha,
        kinds: row.kinds,
      };
      // 이미 끝낸 면제 — 처음 끝낸 사람 · 시각 · 사유를 덮지 않는다(보관 · 복구의 멱등과 같다 · REQ-API-256)
      if (row.revoked_at !== null) {
        return {
          approval_id: row.id,
          revoked_at: toDate(row.revoked_at).toISOString(),
          revoked_by_user_id: row.revoked_by_user_id ?? '',
          revoke_reason: row.revoke_reason ?? '',
          ...scope,
          unchanged: true as const,
        };
      }
      const { rows: done } = await tx.execute<{ revoked_at: unknown }>(sql`
        UPDATE approval
           SET revoked_at = now(), revoked_by_user_id = ${input.userId}, revoke_reason = ${reason}
         WHERE id = ${row.id}
     RETURNING revoked_at
      `);
      await emit({
        type: NERV_EVENT_PHASE2.GATE_BYPASS_REVOKED,
        projectId: input.projectId,
        subjectType: 'approval',
        subjectId: row.id,
        ...(row.task_key === null ? {} : { subjectKey: row.task_key }),
        actorUserId: input.userId,
        isAgent: input.actor.isAgent,
        payload: {
          reason,
          ...(row.task_key === null ? {} : { task_id: row.subject_id, task_key: row.task_key }),
          ...(row.branch === null ? {} : { branch: row.branch, head_sha: row.head_sha }),
          kinds: row.kinds,
          waiver_by_user_id: row.by_user_id,
          // 낸 사람이 아닌 사람이 끝냈으면 낸 사람에게 알린다 — 그 사람의 브랜치 · 작업이 다시 막힐 수 있다
          notify_user_ids: row.by_user_id === input.userId ? [] : [row.by_user_id],
        },
      });
      return {
        approval_id: row.id,
        revoked_at: toDate(done[0]?.revoked_at).toISOString(),
        revoked_by_user_id: input.userId,
        revoke_reason: reason,
        ...scope,
      };
    });
  }

  /**
   * **결재 SLA 한 판**(2026-10-15 · 사람 결정 · spec-workflow §2.6 SLA 표). 워커 잡(`approval-reminder`)이 하트비트 간격으로
   * 부른다. 순서가 뜻을 만든다 — **만료가 먼저다**: 7일을 넘긴 스펙 결재가 초안으로 돌아간 뒤에는 대기가 아니라서 같은
   * 판의 지연 · 리마인더가 그것을 다시 알리지 않는다. 셋 다 이미 낸 단계를 이벤트가 기억하므로 자주 돌아도 두 번 내지
   * 않는다(워커는 advisory lock 아래 하나만 돈다 · REQ-CB-011).
   */
  async slaDue(): Promise<{ expired: number; escalated: number; reminded: number }> {
    const { expired } = await this.expireDue();
    const { escalated } = await this.escalateDue();
    const { reminded } = await this.remindDue();
    return { expired, escalated, reminded };
  }

  /**
   * **결재 리마인더**(2026-10-11 · REQ-API-296 · spec-workflow §2.6 SLA 표).
   *
   * 아직 결정되지 않은 결재를 요청 뒤 4시간에 한 번(1회째 · 앱 안), 1일에 한 번(2회째 · 앱 안과 메일 요약) 다시
   * 알린다. 단계마다 **한 번만** 낸다 — 이미 낸 단계는 `approval.reminded` 이벤트가 기억한다(새 열을 두지 않는다:
   * 이벤트 로그가 정본이고, 워커는 advisory lock 아래 하나만 돈다). 워커가 멈춰 있다가 1일을 넘겨 처음 보면
   * 2회째만 낸다 — 지난 1회째를 뒤늦게 내지 않는다.
   *
   * **라운드마다 센다**(2026-10-15 · REQ-API-304). 만료 · 거절 뒤 다시 제출하면 남아 있던 자리를 다시 쓰고 요청 시각이
   * 그 제출로 바뀐다. 지난 라운드의 리마인더까지 세면 다시 낸 검토는 한 번도 다시 알리지 않는다 — 이번 요청 뒤의
   * 이벤트만 센다.
   *
   * 대기의 조건은 받은 요청과 같다(`waitingApprovalsSql`). 요청 뒤 7일이 지난 결재는 다시 알리지 않는다(스펙 결재는
   * 그때 만료된다). "대체 승인자 후보 표시"는 후보를 고르는 규칙이 없어 하지 않는다. 받는 사람은 알림 라우팅이 정한다.
   */
  async remindDue(): Promise<{ reminded: number }> {
    // 높은 단계부터 — 지금 닿은 가장 높은 단계 하나만 낸다
    const steps = [...APPROVAL_REMINDER_STEPS].sort((a, b) => b.afterSeconds - a.afterSeconds);
    const first = Math.min(...APPROVAL_REMINDER_STEPS.map((s) => s.afterSeconds));
    const { from, where } = waitingApprovalsSql();
    return this.events.transact(async (tx, emit) => {
      const { rows } = await tx.execute<{
        id: string;
        project_id: string;
        requested_by_user_id: string;
        subject_type: string;
        subject_id: string;
        age: number;
        reminded: number;
      }>(sql`
        SELECT a.id, a.project_id, a.requested_by_user_id, a.subject_type::text AS subject_type,
               a.subject_id, extract(epoch FROM now() - a.requested_at)::int AS age,
               COALESCE((SELECT max((e.payload->>'level')::int) FROM event e
                          WHERE e.subject_type = 'approval' AND e.subject_id = a.id
                            AND e.type = ${NERV_EVENT.APPROVAL_REMINDED}
                            AND e.occurred_at >= a.requested_at), 0) AS reminded
          ${from} ${where}
           AND a.requested_at <= now() - ${sqlSeconds(first)}
           AND a.requested_at > now() - ${sqlSeconds(APPROVAL_REMINDER_WINDOW_SECONDS)}
         ORDER BY a.requested_at
      `);
      let reminded = 0;
      for (const row of rows) {
        const step = steps.find((s) => row.age >= s.afterSeconds);
        if (step === undefined || step.level <= row.reminded) continue;
        await emit({
          type: NERV_EVENT.APPROVAL_REMINDED,
          projectId: row.project_id,
          subjectType: 'approval',
          subjectId: row.id,
          // 사람이 한 일이 아니다 — 시간이 지난 것이다. 받는 사람에서 뺄 요청자는 payload 가 든다
          actorUserId: null,
          isAgent: false,
          payload: {
            level: step.level,
            requested_by_user_id: row.requested_by_user_id,
            approval_subject_type: row.subject_type,
            approval_subject_id: row.subject_id,
          },
        });
        reminded += 1;
      }
      return { reminded };
    });
  }

  /**
   * **지연 결재 — T+2d 에스컬레이션**(2026-10-15 · 사람 결정 · REQ-API-305 · spec-workflow §2.6).
   *
   * 결정되지 않은 채 요청 뒤 2일을 넘긴 결재마다(라운드마다) ★`approval.overdue` 를 한 번 낸다. **누구에게 알릴지는
   * 알림 라우팅이 정한다** — 결정할 수 있는데 요청 알림을 받지 못한 사람(직군 자리 · 지정 결재의 admin)에게만 중요
   * 알림이 간다. 기본 큐 결재는 요청 알림을 이미 admin · planner 가 받았으므로 받는 사람이 없고, 받은 요청 카드와
   * 프로젝트 개요의 "지연" 표시가 그 자리를 맡는다(`overdue` · EP-APR-08). 이벤트는 그래도 남긴다 — 감사와 활동이
   * "이 결재가 2일을 넘겼다" 를 셀 수 있게.
   *
   * 만료하지 않는 결재(계획 · 발견 하향)는 7일이 지나도 여기서 한 번 알린 뒤로는 표시만 남는다(2026-10-15 — 돌아갈
   * 초안이 없는 결재는 만료하지 않는다. 사람이 다시 정할 수 있는 기본값이다).
   */
  async escalateDue(): Promise<{ escalated: number }> {
    const { from, where } = waitingApprovalsSql();
    return this.events.transact(async (tx, emit) => {
      const { rows } = await tx.execute<{
        id: string;
        project_id: string;
        requested_by_user_id: string;
        subject_type: string;
        subject_id: string;
        assignee_user_id: string | null;
        assignee_role: string | null;
        waited_seconds: number;
      }>(sql`
        SELECT a.id, a.project_id, a.requested_by_user_id, a.subject_type::text AS subject_type,
               a.subject_id, a.assignee_user_id, a.assignee_role::text AS assignee_role,
               extract(epoch FROM now() - a.requested_at)::int AS waited_seconds
          ${from} ${where}
           AND a.requested_at <= now() - ${sqlSeconds(APPROVAL_ESCALATION_SECONDS)}
           -- 라운드마다 한 번 — 이번 요청 뒤에 낸 에스컬레이션이 있으면 지난다
           AND NOT EXISTS (
             SELECT 1 FROM event e
              WHERE e.subject_type = 'approval' AND e.subject_id = a.id
                AND e.type = ${NERV_EVENT.APPROVAL_OVERDUE}
                AND e.occurred_at >= a.requested_at)
         ORDER BY a.requested_at
      `);
      for (const row of rows) {
        await emit({
          type: NERV_EVENT.APPROVAL_OVERDUE,
          projectId: row.project_id,
          subjectType: 'approval',
          subjectId: row.id,
          // 리마인더와 같다 — 시간이 지난 것이고, 받는 사람에서 뺄 요청자는 payload 가 든다
          actorUserId: null,
          isAgent: false,
          payload: {
            requested_by_user_id: row.requested_by_user_id,
            approval_subject_type: row.subject_type,
            approval_subject_id: row.subject_id,
            // 누구의 큐인가 — 받는 사람이 여기서 갈린다(지정 · 직군 자리면 admin, 기본 큐면 없음)
            queue:
              row.assignee_user_id !== null
                ? 'assignee'
                : row.assignee_role !== null
                  ? 'role_slot'
                  : 'default',
            ...(row.assignee_role === null ? {} : { assignee_role: row.assignee_role }),
            waited_seconds: row.waited_seconds,
          },
        });
      }
      return { escalated: rows.length };
    });
  }

  /**
   * **결재 만료 — T+7d**(2026-10-15 · 사람 결정 · REQ-API-304 · spec-workflow §2.6).
   *
   * 스펙 결재가 요청 뒤 7일 동안 결정되지 않으면 그 버전을 **거절과 같은 전이**로 초안에 되돌린다 — `submitted_at` 을
   * 비우므로 라운드 규칙도 거절과 같다: T3 에서 이미 채워진 승인은 다시 제출한 라운드에서 세지 않는다. **결재 행에는
   * 결정을 쓰지 않는다** — 결정은 사람의 것이고(결정된 행에는 결정자가 있다 · `approval_decided_by_ck`), 결정 어휘를 늘리지
   * 않는다. 만료라는 사실은 ★`approval.expired`(대상은 그 버전 · 라운드마다 한 번)가 남기고, 받은 요청의 만료 탭 · 하트비트
   * 역채널(`approval_expired`)이 그 이벤트에서 파생한다. 요청자에게 보통 알림이 간다.
   *
   * 돌아갈 초안이 없는 결재(계획 · 발견 하향)는 만료하지 않는다 — 에스컬레이션만 한다(2026-10-15 기본값).
   * 문서마다 제 트랜잭션이다 — 한 문서의 실패가 다른 문서의 만료를 되돌리지 않는다.
   */
  async expireDue(): Promise<{ expired: number }> {
    const { from, where } = waitingApprovalsSql();
    const { rows } = await this.db.execute<{ project_id: string; spec_version_id: string }>(sql`
      SELECT DISTINCT a.project_id, a.subject_id AS spec_version_id
        ${from} ${where}
         AND a.subject_type = 'spec_version'
         AND a.requested_at <= now() - ${sqlSeconds(APPROVAL_EXPIRY_SECONDS)}
    `);
    let expired = 0;
    for (const row of rows) {
      if (await this.expireOne(row.project_id, row.spec_version_id)) expired += 1;
    }
    return { expired };
  }

  /** 문서 하나의 만료 — 잠근 뒤 다시 본다(그 사이 사람이 결정했을 수 있다) */
  private expireOne(projectId: string, specVersionId: string): Promise<boolean> {
    return this.events.transact(async (tx, emit) => {
      // **결재 자리를 먼저, 문서를 다음에 잠근다** — 결정(`decideInTx` → `applyToSubject`)과 같은 순서다. 그러면 같은
      // 문서를 두고 결정과 만료가 겹쳐도 한쪽이 기다릴 뿐 교착하지 않는다
      const { rows: slots } = await tx.execute<{
        id: string;
        requested_by_user_id: string;
        requested_by_session_id: string | null;
        requested_at: string;
        due: boolean;
      }>(sql`
        SELECT a.id, a.requested_by_user_id, a.requested_by_session_id,
               a.requested_at::text AS requested_at,
               (a.requested_at <= now() - ${sqlSeconds(APPROVAL_EXPIRY_SECONDS)}) AS due
          FROM approval a
         WHERE a.project_id = ${projectId} AND a.subject_type = 'spec_version'
           AND a.subject_id = ${specVersionId} AND a.decision IS NULL AND NOT a.is_bypass
         ORDER BY a.assignee_role NULLS FIRST, a.id
           FOR UPDATE OF a
      `);
      const first = slots[0];
      if (first === undefined || !slots.some((slot) => slot.due)) return false;
      const { rows: docs } = await tx.execute<{
        status: string;
        submitted_at: string | null;
        spec_key: string;
        version_no: number;
      }>(sql`
        SELECT sv.status::text AS status, sv.submitted_at::text AS submitted_at,
               s.key AS spec_key, sv.version_no
          FROM spec_version sv JOIN spec s ON s.id = sv.spec_id
         WHERE sv.id = ${specVersionId} AND s.project_id = ${projectId}
           FOR UPDATE OF sv
      `);
      const doc = docs[0];
      if (doc === undefined || doc.status !== 'in_review') return false;
      // 이번 라운드에 채워진 승인 — 다시 제출하면 세지 않는다. 감사가 "무엇이 무효가 됐나" 에 답하게 남긴다
      const { rows: counted } = await tx.execute<{ required: number; given: number }>(
        quorumSql(specVersionId, doc.submitted_at),
      );
      if (!(await this.specs.expireInTxForApproval(tx, emit, { projectId, specVersionId }))) {
        return false;
      }
      const ids = slots.map((slot) => slot.id);
      // 끝난 요청의 그림자 알림(요청 · 리마인더 · 지연)을 함께 닫는다 — 결정과 같은 규율이다(REQ-API-176)
      for (const id of ids) await closeRequestNotifications(tx, 'approval', id);
      // 기다리던 세션을 깨운다 — 결정과 같은 조건이다(REQ-API-134)
      const sessions = new Set(
        slots.map((slot) => slot.requested_by_session_id).filter((id): id is string => id !== null),
      );
      for (const sessionId of sessions) await this.wakeWaitingSession(tx, sessionId, ids);
      await emit({
        type: NERV_EVENT.APPROVAL_EXPIRED,
        projectId,
        subjectType: 'spec_version',
        subjectId: specVersionId,
        subjectKey: doc.spec_key,
        // 사람이 한 일이 아니다 — 7일이 지났다
        actorUserId: null,
        isAgent: false,
        fromState: 'in_review',
        toState: 'draft',
        payload: {
          approval_id: first.id,
          approval_ids: ids,
          requested_by_user_id: first.requested_by_user_id,
          // 하트비트 역채널이 이 값으로 기다리던 세션을 찾는다(REQ-API-306)
          requested_by_session_id: first.requested_by_session_id,
          requested_at: first.requested_at,
          version_no: doc.version_no,
          // 이번 라운드에 채워진 승인과 필요한 수 — 다시 제출한 라운드에서는 세지 않는다
          approvals_given: counted[0]?.given ?? 0,
          approvals_required: counted[0]?.required ?? ids.length,
        },
      });
      return true;
    });
  }

  /**
   * EP-APR-08 — **결재 흐름**(2026-10-15 · 사람 결정 · REQ-API-305 · REQ-API-307). 프로젝트 개요가 쓴다.
   *
   * ① `overdue` — 지금 요청 뒤 2일을 넘긴 결재 수(받은 요청과 같은 대기 조건 · 프로젝트 전체). 개요의 "지연 결재" 칩이다.
   * ② `lag` — **역할 큐 재검토 지표**(spec-workflow §2.2). 결재는 특정인을 지정하지 않고 역할 큐로 간다(2026-09-28). 같은
   *    역할의 사람이 많아 서로 미루면 그 결정을 다시 본다 — 그 신호를 숫자로 정했다: 최근 30일에 요청된 결재 가운데
   *    2회째 리마인더(T+1d)까지 간 비율이 30%를 넘으면 재검토한다. 분모는 그 창에 요청된 결재(면제 제외) 가운데
   *    **결정됐거나 2회째 리마인더까지 간 것**이다 — 아직 하루가 안 된 결재는 어느 쪽인지 모르므로 세지 않는다. 다시
   *    제출한 결재 자리는 새 라운드로 센다(리마인더와 같은 규칙). 창과 기준은 시작값이다(`ROLE_QUEUE_REVIEW_*`).
   */
  async flow(projectId: string): Promise<{
    overdue: number;
    lag: {
      window_days: number;
      total: number;
      late: number;
      ratio: number | null;
      threshold: number;
      review_due: boolean;
    };
  }> {
    const { from, where } = waitingApprovalsSql();
    const lateLevel = Math.max(...APPROVAL_REMINDER_STEPS.map((s) => s.level));
    const { rows } = await this.db.execute<{ overdue: number; total: number; late: number }>(sql`
      SELECT (SELECT count(*) ${from} ${where}
                 AND a.project_id = ${projectId}
                 AND a.requested_at <= now() - ${sqlSeconds(APPROVAL_ESCALATION_SECONDS)})::int AS overdue,
             count(*) FILTER (WHERE x.decided OR x.late)::int AS total,
             count(*) FILTER (WHERE x.late)::int AS late
        FROM (
          SELECT a.decision IS NOT NULL AS decided,
                 EXISTS (
                   SELECT 1 FROM event e
                    WHERE e.subject_type = 'approval' AND e.subject_id = a.id
                      AND e.type = ${NERV_EVENT.APPROVAL_REMINDED}
                      AND (e.payload->>'level')::int >= ${lateLevel}
                      AND e.occurred_at >= a.requested_at) AS late
            FROM approval a
           WHERE a.project_id = ${projectId} AND NOT a.is_bypass
             AND a.requested_at > now() - make_interval(days => ${ROLE_QUEUE_REVIEW_WINDOW_DAYS})
        ) x
    `);
    const row = rows[0] ?? { overdue: 0, total: 0, late: 0 };
    const ratio = row.total === 0 ? null : row.late / row.total;
    return {
      overdue: row.overdue,
      lag: {
        window_days: ROLE_QUEUE_REVIEW_WINDOW_DAYS,
        total: row.total,
        late: row.late,
        ratio,
        threshold: ROLE_QUEUE_REVIEW_THRESHOLD,
        review_due: ratio !== null && ratio > ROLE_QUEUE_REVIEW_THRESHOLD,
      },
    };
  }

  /** 승인 요청 생성 — SpecService 가 부르는 것과 같은 재사용 규칙을 쓴다. */
  async request(input: {
    projectId: string;
    subjectType: 'spec_version' | 'change_request' | 'plan' | 'question';
    subjectId: string;
    requestedByUserId: string;
    /**
     * **누가 기다리고 있는가**(2026-09-07 · REQ-API-133). 이 값이 비어 있으면 결정이 나도
     * 돌려줄 곳이 없다 — 하트비트 역채널은 이 열로 수신자를 찾는다.
     */
    requestedBySessionId?: string | null;
    assigneeUserId?: string | null;
    /**
     * **직군 슬롯**(2026-09-07 · REQ-API-138). 매트릭스의 ○ 는 "지정 시" 라는 뜻이고 이 열이
     * 그 지정이다 — 이 값이 있으면 그 역할(과 admin)만 이 카드를 내린다.
     */
    assigneeRole?: string | null;
  }): Promise<{ approval_id: string; reused: boolean }> {
    return this.events.transact(async (tx, emit) => {
      const { rows: existing } = await tx.execute<{ id: string }>(sql`
        SELECT id FROM approval
         WHERE project_id = ${input.projectId} AND subject_type = ${input.subjectType}::approval_subject_type
           AND subject_id = ${input.subjectId} AND decision IS NULL
      `);
      const found = existing[0]?.id;
      if (found !== undefined) return { approval_id: found, reused: true };

      const approvalId = newId();
      await tx.execute(sql`
        INSERT INTO approval (id, project_id, subject_type, subject_id, requested_by_user_id,
                              requested_by_session_id, assignee_user_id, assignee_role)
        VALUES (${approvalId}, ${input.projectId}, ${input.subjectType}::approval_subject_type,
                ${input.subjectId}, ${input.requestedByUserId},
                ${input.requestedBySessionId ?? null}, ${input.assigneeUserId ?? null},
                ${input.assigneeRole ?? null}::member_role)
      `);
      await emit({
        type: NERV_EVENT.APPROVAL_REQUESTED,
        projectId: input.projectId,
        subjectType: 'approval',
        subjectId: approvalId,
        actorUserId: input.requestedByUserId,
        isAgent: false,
      });
      return { approval_id: approvalId, reused: false };
    });
  }

  /** 콘텐츠 지문 — 카드가 보여준 것과 승인되는 것이 같은지 판정하는 축이다. */
  static hashOf(body: string): string {
    return createHash('sha256').update(body, 'utf8').digest('hex');
  }

  /**
   * 자기가 요청한 결재를 자기가 승인할 수 있는가 — **두 가지 완화**가 있다.
   *
   * ① **소규모**: 프로젝트에 사람이 하나뿐이면 규칙이 성립하지 않는다. 둘째 사람이 없는데
   *    "둘째 사람이 승인하라" 는 것은 요구가 아니라 막다른 길이다.
   * ② **admin**(2026-08-30 — 사람 결정): 조직·프로젝트를 책임지는 사람은 자기 요청을
   *    스스로 결재할 수 있다. 지시자≠승인자 규칙이 막으려는 것은 **에이전트가 자기 산출물을
   *    통과시키는 것**이고(D-01), 사람 admin 이 자기 판단에 서명하는 것은 다른 일이다 —
   *    admin 이 없으면 그 프로젝트의 어떤 결재도 끝나지 않는 상황이 생긴다.
   *    **planner 도 같다**(2026-10-11 — 사람 결정 · REQ-API-288). 기획자가 자기 세션이 쓴 초안을
   *    읽고 그 자리에서 승인하는 것이 주 경로라, 그 사람에게 매번 다른 승인자를 찾게 하면 결재가
   *    형식이 된다. 정족수(T3 의 서로 다른 2인)는 이 완화와 상관없이 그대로다.
   *
   * 둘 다 **감사에 남는다**: 이벤트 페이로드의 `self_approved` 가 그 자리다.
   * 예외를 허용하는 것과 그것을 감추는 것은 다른 일이다.
   */
  private async assertSelfApprovalAllowed(
    tx: Parameters<Parameters<NervDb['transaction']>[0]>[0],
    projectId: string,
    userId: string,
    approval: { requested_by_user_id: string; author_user_id: string | null },
    selfKind: 'requester' | 'author' | 'session_owner',
  ): Promise<void> {
    // **소규모 완화의 축은 멤버 수가 아니라 승인 가능한 사람 수다**(2026-09-07 · §2.3 문장
    // 그대로: "승인 가능한 다른 역할이 없으면 자동 완화"). 멤버를 세면 viewer 다섯이 있는
    // 프로젝트에서 완화가 꺼지고, 그 다섯 중 누구도 결재를 내릴 수 없어 문서가 갇힌다.
    // 조직 단위 멤버십은 **그 조직의 것만** 센다(REQ-API-125).
    const { rows } = await tx.execute<{ n: number }>(sql`
      SELECT count(DISTINCT m.user_id)::int AS n FROM membership m
        JOIN project p ON p.id = ${projectId}
       WHERE m.org_id = p.org_id
         AND (m.project_id = p.id OR m.project_id IS NULL)
         AND m.role::text IN (${sql.join(
           DECIDER_ROLES.map((r) => sql`${r}`),
           sql`, `,
         )})
         AND m.user_id <> ${userId}
         AND m.user_id <> ${approval.requested_by_user_id}
         AND (${approval.author_user_id}::uuid IS NULL OR m.user_id <> ${approval.author_user_id})
    `);
    if ((rows[0]?.n ?? 0) === 0) {
      this.logger.warn(`소규모 완화 — 자기 승인을 허용한다(감사 기록됨) user=${userId}`);
      return;
    }

    // 프로젝트 멤버십과 **조직 단위 멤버십**을 함께 본다 — 조직 admin 만 가진 사람은
    // 프로젝트 행이 없어서 한 행 판정에서는 아무 역할도 없는 사람이 된다(2026-08-24 와 같은 함정).
    // 목록은 `SELF_APPROVAL_ROLES` 다 — admin(2026-08-30) · planner(2026-10-11 사람 결정 · REQ-API-288).
    const { rows: allowed } = await tx.execute<{ role: string }>(sql`
      SELECT role::text AS role FROM membership
       WHERE user_id = ${userId}
         AND role::text IN (${sql.join(
           SELF_APPROVAL_ROLES.map((r) => sql`${r}`),
           sql`, `,
         )})
         AND (project_id = ${projectId}
              OR (project_id IS NULL
                  AND org_id = (SELECT org_id FROM project WHERE id = ${projectId})))
       LIMIT 1
    `);
    if (allowed[0] !== undefined) {
      this.logger.warn(`${allowed[0].role} 자기 승인 — 허용한다(감사 기록됨) user=${userId}`);
      return;
    }

    // 축마다 다른 문장을 준다 — "요청자는 승인할 수 없습니다" 를 작성자에게 보이면
    // 그 사람은 자기가 요청하지 않았다는 것을 알기 때문에 화면이 틀렸다고 읽는다.
    const key =
      selfKind === 'author'
        ? 'error.auth.self_approve_author'
        : selfKind === 'session_owner'
          ? 'error.auth.self_approve_session_owner'
          : 'error.auth.self_approve';
    throw new NervError(NERV_ERROR.FORBIDDEN, msg(key), {
      kind: 'self_approval',
      self_kind: selfKind,
      // 막다른 길에 세우지 않는다 — 누가 할 수 있는지 말한다
      allowed_roles: DECIDER_ROLES,
    });
  }
}
