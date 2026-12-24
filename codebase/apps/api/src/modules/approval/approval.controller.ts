// REST — 받은 요청 · 결정 · 질문 답변 (api.md §2.6)
//
// 이 표면이 Phase 1 종료 게이트의 대상이다: 파일럿 2주간 **플랫폼 밖에서 처리된 승인 0건**.
// 그러려면 승인이 여기서 되는 것만으로는 부족하고, 여기서 **되어야만** 해야 한다 —
// 그래서 결정은 사람 전용이다. 사람이 에이전트 세션에서 대답한 결정을 전하는 A3 도구(`nerv_spec_approve` ·
// `nerv_approval_decide` · `nerv_question_answer` · 사람 결정 2026-10-11 · 2026-12-24)도 같은 서비스의 판정을
// 거치고, 이 REST 표면은 토큰을 받지 않는다.

import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApprovalBulkDecisionInput,
  ApprovalDecisionInput,
  GateBypassInput,
  GateBypassRevokeInput,
  msg,
  negotiateLocale,
  NERV_ERROR,
  QuestionAnswerInput,
  renderMessage,
  SpecDirectApproveBulkInput,
  SpecDirectApproveInput,
} from '@nerv/schema';
import { NervError } from '../../common/nerv-exception.filter.js';
import { parseBody } from '../../common/parse-body.js';
import type { Actor } from '../../common/human-only.js';
import { ProjectAccessGuard } from '../../common/project-access.guard.js';
import { RequireRole, RequireScope } from '../../common/route-permission.js';
import type { ProjectRequest } from '../../common/project-access.guard.js';
import { ApprovalService } from './approval.service.js';
import type { ApprovalDecision } from './approval.service.js';
import { QuestionService } from './question.service.js';

@Controller('api/v1/projects/:proj')
@UseGuards(ProjectAccessGuard)
export class ApprovalController {
  constructor(
    private readonly approvals: ApprovalService,
    private readonly questions: QuestionService,
  ) {}

  /**
   * 프로젝트 소속 받은 요청 — **전역과 같은 목록을 프로젝트로 좁힌 것**이다(EP-APR-01).
   * **사람 전용이고 판정은 서비스에 있다**(REQ-API-123).
   */
  @RequireScope('spec:read')
  @Get('inbox')
  inbox(
    @Req() req: ProjectRequest,
    @Query('state') state?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    // 유형(2026-10-16 · REQ-API-337) — 쉼표 목록이고 어휘 판정은 서비스가 한다
    @Query('kind') kind?: string,
  ): Promise<unknown> {
    const { projectId, userId, actor } = human(req);
    return this.approvals.inbox({
      projectId,
      userId,
      actor,
      state: state ?? null,
      cursor: cursor ?? null,
      limit: limit ?? null,
      kind: kind ?? null,
    });
  }

  /**
   * EP-SPEC-26 — 이 프로젝트에서 내가 결정할 수 있는 스펙 결재(REQ-API-267). 스펙 목록의 "결재 대기" 칩이
   * 켜질 때만 부른다. 판정은 받은 요청과 한 벌이고, **사람 전용**이다(REQ-API-123)
   */
  @RequireScope('spec:read')
  @Get('specs/pending-approvals')
  pendingSpecApprovals(@Req() req: ProjectRequest): Promise<unknown> {
    const { projectId, userId, actor } = human(req);
    return this.approvals.pendingSpecApprovals({ projectId, userId, actor });
  }

  /**
   * EP-SPEC-29 — 내가 바로 승인할 수 있는 초안(2026-10-11 · REQ-API-290). 스펙 목록의 "초안 승인" 칩이
   * 켜질 때만 부른다. **사람 전용**이고, 바로 승인할 수 없는 역할이면 빈 목록이다
   */
  @RequireScope('spec:read')
  @Get('specs/approvable-drafts')
  approvableDrafts(@Req() req: ProjectRequest): Promise<unknown> {
    const { projectId, userId, actor } = human(req);
    return this.approvals.approvableDrafts({ projectId, userId, actor });
  }

  /**
   * EP-SPEC-28 — 일괄 바로 승인(2026-10-11 · REQ-API-289). 문구 재료는 요청 로케일로 렌더한다 — 도메인은
   * 로케일을 모른다(EP-APR-06 과 같다). 만드는 것이 아니라 결정하는 동작이라 200 이다.
   */
  @RequireScope('spec:approve')
  @Post('specs/approve-drafts')
  @HttpCode(HttpStatus.OK)
  async approveDrafts(
    @Req() req: ProjectRequest,
    @Body() body: Record<string, unknown>,
  ): Promise<unknown> {
    const { projectId, userId, actor } = human(req);
    const input = parseBody(SpecDirectApproveBulkInput, body);
    const locale = negotiateLocale(req.headers?.['accept-language'] ?? null);
    const outcome = await this.approvals.approveDirectBulk({
      actor,
      projectId,
      userId,
      items: input.items.map((item) => ({
        versionId: item.version_id,
        seenContentHash: item.seen_content_hash,
      })),
    });
    return {
      ...outcome,
      results: outcome.results.map(({ descriptor, ...rest }) => ({
        ...rest,
        ...(descriptor === undefined ? {} : { message: renderMessage(descriptor, locale) }),
      })),
    };
  }

  /**
   * EP-SPEC-27 — **바로 승인**(2026-10-11 사람 결정 · REQ-API-287). 검토 요청과 내 승인을 한 번에 한다.
   * REST 는 **사람 전용**이다 — 토큰은 MCP 도구(`nerv_spec_approve` · A3)로만 온다. 판정은 서비스에 있다.
   */
  @RequireScope('spec:approve')
  @Post('spec-versions/:ver/approve')
  @HttpCode(HttpStatus.OK)
  approveDraft(
    @Req() req: ProjectRequest,
    @Param('ver') ver: string,
    @Body() body: Record<string, unknown>,
  ): Promise<unknown> {
    const { projectId, userId, actor } = human(req);
    const input = parseBody(SpecDirectApproveInput, body);
    return this.approvals.approveDirect({
      actor,
      surface: 'rest',
      projectId,
      specVersionId: ver,
      userId,
      seenContentHash: input.seen_content_hash,
      ...(input.cr_actions == null ? {} : { crActions: input.cr_actions }),
    });
  }

  /**
   * EP-APR-08 — 결재 흐름(2026-10-15 · REQ-API-305 · 307). 프로젝트 개요의 "지연 결재" 수와 역할 큐 재검토 지표다.
   * 사람마다 다른 값이 아니라 프로젝트의 수라 읽기 권한이면 된다.
   */
  @RequireScope('spec:read')
  @Get('approvals/flow')
  flow(@Req() req: ProjectRequest): Promise<unknown> {
    const { projectId } = human(req);
    return this.approvals.flow(projectId);
  }

  /** EP-QST-01 — 질문 목록(기본 `open` · 어휘 판정은 서비스가 한다 · REQ-API-126) */
  @RequireScope('spec:read')
  @Get('questions')
  questionList(@Req() req: ProjectRequest, @Query('status') status?: string): Promise<unknown> {
    const { projectId } = human(req);
    return this.approvals.questions({
      projectId,
      status: status ?? null,
    });
  }

  /**
   * EP-APR-04 — 게이트 면제. 면제도 결재 레코드다(FR-10).
   * **사람 전용이고 판정은 서비스에 있다**(REQ-API-123 — 역할 문턱은 PAT 도 지난다).
   */
  @RequireRole('admin', 'planner', 'developer')
  @Post('gates/bypass')
  bypass(@Req() req: ProjectRequest, @Body() body: Record<string, unknown>): Promise<unknown> {
    const { projectId, userId, actor } = human(req);
    const bypass = parseBody(GateBypassInput, body);
    return this.approvals.bypass({
      projectId,
      subjectType: 'gate_bypass',
      // 브랜치 면제면 대상 칸은 서비스가 프로젝트로 채운다(REQ-API-339) — 스키마가 둘 중 하나만 받는다
      subjectId: bypass.subject_id ?? projectId,
      userId,
      reason: bypass.reason,
      actor,
      // 범위를 고른 면제(REQ-API-274) — 종류마다 면제할 수 있는 역할은 서비스가 판정한다(D-05)
      ...(bypass.kinds === undefined ? {} : { kinds: bypass.kinds }),
      ...(bypass.branch === undefined ? {} : { branch: bypass.branch }),
      ...(bypass.head_sha === undefined ? {} : { headSha: bypass.head_sha }),
      roles: req.nervRoles ?? [],
    });
  }

  /**
   * EP-APR-09 — 면제 끝내기(2026-10-17 · 사람 결정 · REQ-API-357). 면제를 지우지 않고 새 결정으로 끝낸다 — 그 뒤의 판정이 세지
   * 않는다. **사람 전용이고 판정은 서비스에 있다** — 낸 사람 또는 admin 인지도 서비스가 본다. 역할 문턱은 면제를 낼 때와 같다
   */
  @RequireRole('admin', 'planner', 'developer')
  @Post('gates/bypass/:id/revoke')
  @HttpCode(HttpStatus.OK)
  revokeBypass(
    @Req() req: ProjectRequest,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ): Promise<unknown> {
    const { projectId, userId, actor } = human(req);
    const input = parseBody(GateBypassRevokeInput, body);
    return this.approvals.revokeBypass({
      projectId,
      approvalId: id,
      userId,
      reason: input.reason,
      actor,
      roles: req.nervRoles ?? [],
    });
  }

  /**
   * EP-QST-03 — 질문 취소. **사람 전용이 아니다**(2026-09-05 · REQ-API-109).
   *
   * 사람이 "물을 일이 아니었다" 고 내리거나, **만든 세션이 스스로 답을 찾아** 거둔다.
   * 후자를 막으면 답이 필요 없어진 질문이 수신함에 남고 사람이 그것을 처리해야 한다.
   * 누가 부를 수 있는지의 판정은 도메인 서비스에 있다(D-05).
   */
  @RequireScope('task:update')
  @Post('questions/:id/cancel')
  cancel(@Req() req: ProjectRequest, @Param('id') id: string): Promise<unknown> {
    const principal = req.nervPrincipal;
    if (principal === undefined) {
      throw new NervError(NERV_ERROR.UNAUTHENTICATED, msg('error.auth.missing'), {
        kind: 'missing',
      });
    }
    return this.questions.cancel({
      projectId: req.nervProjectId ?? '',
      questionId: id,
      userId: principal.userId,
      isAgent: principal.isAgent,
    });
  }

  /** EP-QST-02 — 질문 답변. **사람 전용이고 판정은 서비스에 있다**(REQ-API-123) */
  @RequireScope('spec:read')
  @Post('questions/:id/answer')
  answer(
    @Req() req: ProjectRequest,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ): Promise<unknown> {
    const { projectId, userId, actor } = human(req);
    const answer = parseBody(QuestionAnswerInput, body);
    return this.questions.answer({
      projectId,
      questionId: id,
      userId,
      actor,
      ...(answer.answer_key == null ? {} : { answerKey: answer.answer_key }),
      ...(answer.answer_md == null ? {} : { answerMd: answer.answer_md }),
    });
  }
}

/**
 * **전역 경로의 주체** — 경로에 프로젝트가 없다(`/api/v1/inbox`).
 *
 * `human()` 과 나뉜 이유가 이것이다: 그쪽은 프로젝트 경로용이라 `nervProjectId` 를
 * 요구하고, 전역 승인함에는 그 값이 없다. 하나로 합치면 전역 라우트가 401 이 된다.
 */
function globalActor(req: ProjectRequest): Actor {
  const principal = req.nervPrincipal;
  if (principal === undefined) {
    throw new NervError(NERV_ERROR.UNAUTHENTICATED, msg('error.auth.missing'), { kind: 'missing' });
  }
  return { userId: principal.userId, isAgent: principal.isAgent };
}

/**
 * 프로젝트 경로의 주체 — 게이트는 여기 없다(D-05 · REQ-API-111).
 *
 * 예전 이름은 `human()` 이었고 이 자리에서 에이전트를 막았다. 막는 것은 도메인의 몫이라
 * 옮겼고, 남은 일은 요청에서 **누가·어느 프로젝트인가**를 읽는 번역뿐이다.
 */
function human(req: ProjectRequest): { projectId: string; userId: string; actor: Actor } {
  const principal = req.nervPrincipal;
  const projectId = req.nervProjectId;
  if (principal === undefined || projectId === undefined) {
    throw new NervError(NERV_ERROR.UNAUTHENTICATED, msg('error.auth.missing'), { kind: 'missing' });
  }
  return {
    projectId,
    userId: principal.userId,
    actor: { userId: principal.userId, isAgent: principal.isAgent },
  };
}

/**
 * 전역 받은 요청 — EP-APR-01·02·03. 경로에 프로젝트가 없다.
 *
 * **사람의 하루는 프로젝트로 나뉘어 있지 않다.** 승인이 프로젝트별로 흩어져 있으면
 * "내가 지금 막고 있는 것"을 세는 곳이 없어지고, 그 순간 승인은 조용히 늦어진다(P4).
 * 그래서 이 표면이 받은 요청의 정본이고, 프로젝트 소속 inbox 는 화면 안의 부분 뷰다.
 */
@Controller('api/v1/approvals')
export class ApprovalInboxController {
  constructor(private readonly approvals: ApprovalService) {}

  /** EP-APR-01 */
  @Get()
  list(
    @Req() req: ProjectRequest,
    @Query('state') state?: string,
    @Query('project') project?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    // slug 는 조직 안에서만 유일하다 — 같은 이름이 두 조직에 있으면 이것으로 좁힌다(REQ-API-213)
    @Query('org') org?: string,
    // 유형(2026-10-16 · 사람 결정 D3 · REQ-API-337) — 쉼표 목록이고 어휘 판정은 서비스가 한다
    @Query('kind') kind?: string,
  ): Promise<unknown> {
    const actor = globalActor(req);
    const userId = actor.userId;
    // 커서·상한은 **번역만 한다** — 해독도 자르기도 서비스의 일이다(D-05 · §1.6)
    return this.approvals.inboxGlobal({
      actor,
      userId,
      state: state ?? null,
      project: project ?? null,
      org: org ?? null,
      cursor: cursor ?? null,
      limit: limit ?? null,
      kind: kind ?? null,
    });
  }

  /**
   * EP-APR-07 — 범위별 결정 수(2026-09-27 · REQ-API-218). **`:id` 보다 먼저** 선언한다 — 뒤에 두면
   * `scopes` 가 결재 id 로 읽힌다.
   */
  @Get('scopes')
  scopes(@Req() req: ProjectRequest): Promise<unknown> {
    const actor = globalActor(req);
    return this.approvals.inboxScopes({ actor, userId: actor.userId });
  }

  /** EP-APR-02 */
  @Get(':id')
  detail(@Req() req: ProjectRequest, @Param('id') id: string): Promise<unknown> {
    const actor = globalActor(req);
    return this.approvals.detail({ approvalId: id, userId: actor.userId, actor });
  }

  /**
   * EP-APR-06 — **일괄 결정**(2026-09-22 · REQ-API-162~164).
   *
   * `:id/decision` 보다 **위에 선언한다** — 세그먼트 수가 달라 실제로 겹치지는 않지만,
   * 읽는 사람에게 "전역 컬렉션에 대한 동작" 이 개별 항목보다 먼저 오는 편이 낫다.
   *
   * 이 자리가 하는 일은 번역뿐이다(D-05): 본문을 검증하고, 서비스가 돌려준 항목별
   * **문구 재료를 요청 로케일로 렌더**한다. 도메인은 로케일을 모른다.
   *
   * **200 이다, 201 이 아니다**(REQ-API-162). 만드는 것이 아니라 결정하는 동작이고, 명세는
   * "200 이 전부 성공을 뜻하지 않는다" 고 적는다. Nest 는 `@HttpCode` 가 없으면 POST 에 201 을
   * 줘서 그동안 201 이었다(2026-09-26 L2 가 찾았다).
   */
  @Post('decisions')
  @HttpCode(HttpStatus.OK)
  async decideBulk(
    @Req() req: ProjectRequest,
    @Body() body: Record<string, unknown>,
  ): Promise<unknown> {
    const actor = globalActor(req);
    const input = parseBody(ApprovalBulkDecisionInput, body);
    const locale = negotiateLocale(req.headers?.['accept-language'] ?? null);
    const outcome = await this.approvals.decideBulk({
      actor,
      userId: actor.userId,
      decision: input.decision as ApprovalDecision,
      items: input.items.map((item) => ({
        id: item.id,
        ...(item.seen_content_hash == null ? {} : { seenContentHash: item.seen_content_hash }),
      })),
      ...(input.comment == null ? {} : { comment: input.comment }),
    });
    return {
      ...outcome,
      results: outcome.results.map(({ descriptor, ...rest }) => ({
        ...rest,
        ...(descriptor === undefined ? {} : { message: renderMessage(descriptor, locale) }),
      })),
    };
  }

  /** EP-APR-03 — 결정. **사람 전용**이고, 지시자≠승인자 판정은 서비스 안에 있다 */
  @Post(':id/decision')
  async decide(
    @Req() req: ProjectRequest,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ): Promise<unknown> {
    const actor = globalActor(req);
    const userId = actor.userId;
    // 전역 경로라 프로젝트를 승인 행에서 되찾는다 — 멤버십 검사는 detail 이 이미 한다.
    await this.approvals.detail({ approvalId: id, userId, actor });
    const projectId = await this.approvals.projectOfApproval(id);
    const input = parseBody(ApprovalDecisionInput, body);
    return this.approvals.decide({
      actor,
      projectId,
      approvalId: id,
      userId,
      decision: input.decision as ApprovalDecision,
      ...(input.comment == null ? {} : { comment: input.comment }),
      ...(input.seen_content_hash == null ? {} : { seenContentHash: input.seen_content_hash }),
      ...(input.cr_actions == null ? {} : { crActions: input.cr_actions }),
      ...(input.resolution == null ? {} : { resolution: input.resolution }),
    });
  }
}
